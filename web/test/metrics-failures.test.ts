import { describe, expect, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { runpodClient } from "@/lib/runpod";
import { Browser, createUser } from "./app";
import { FakeRunpod, type Reply } from "./fake-runpod";
import {
  completed,
  fakesForThisFile,
  FOLLOWER_RUNS_FAILED,
  JOBS_FINISHED,
  pushedSince,
  RUNPOD_CALLS_FAILED,
  userWithJob,
} from "./metrics-helpers";

const UNAVAILABLE: Reply = { status: 503, body: { error: "unavailable" } };

const fakes = fakesForThisFile();

function failedStatusCalls() {
  return failedCalls({ call: "status" });
}

function failedCalls(labels: { call: string; status?: string; endpoint?: string }) {
  return fakes.grafana.counter(RUNPOD_CALLS_FAILED, labels) ?? 0;
}

async function addedByTheServerProcess(labels: { call: string; status: string }, failACall: () => Promise<void>) {
  await failACall();
  const afterTheFirstFailure = Date.now();
  await expect
    .poll(() => fakes.grafana.reportedAt(RUNPOD_CALLS_FAILED, labels), { message: "the server's running total, pushed after a first failure" })
    .toBeGreaterThan(afterTheFirstFailure);
  const before = failedCalls(labels);
  await failACall();
  await expect.poll(() => failedCalls(labels), { message: "the second failure arrives" }).toBeGreaterThan(before);
  return failedCalls(labels) - before;
}

function failedFollowerRuns() {
  return fakes.grafana.counter(FOLLOWER_RUNS_FAILED) ?? 0;
}

async function failedFollowerRunsPushedSince(time: number) {
  await expect
    .poll(() => fakes.grafana.reportedAt(FOLLOWER_RUNS_FAILED), { message: "a push made after the given moment" })
    .toBeGreaterThan(time);
  return failedFollowerRuns();
}

function statusRequests() {
  return fakes.runpod.requests.filter((request) => request.path.startsWith("/status/")).length;
}

describe("Failed calls to Runpod, as Grafana Cloud receives them", () => {
  it("a 503 on status through every retry is counted once, with call status and the HTTP status", async () => {
    const { step } = await userWithJob(fakes, "a lighthouse in fog");
    const before = failedCalls({ call: "status", status: "503" });
    const beforeUnderAnyStatus = failedStatusCalls();
    fakes.runpod.script({ statuses: [UNAVAILABLE] });

    await step();

    expect(statusRequests(), "the first attempt and three retries").toBe(4);
    await expect.poll(() => failedCalls({ call: "status", status: "503" })).toBe(before + 1);
    expect(failedStatusCalls(), "counted under one status only").toBe(beforeUnderAnyStatus + 1);
    expect(fakes.grafana.labelValues(RUNPOD_CALLS_FAILED, "endpoint", { call: "status", status: "503" })).toEqual(["image"]);
  });

  it("a failed call to the Video Endpoint is counted with endpoint video, apart from the Image Endpoint's", async () => {
    const videoEndpoint = await FakeRunpod.start();
    try {
      videoEndpoint.script({ cancel: { status: 418, body: { error: "no" } } });
      const runpod = runpodClient({ name: "video", id: "video-endpoint", apiKey: "video-key", apiBase: videoEndpoint.url }, []);
      const imageBefore = failedCalls({ call: "cancel", status: "418", endpoint: "image" });

      await expect(runpod.cancel("a-video-job")).rejects.toThrow("418");

      await expect.poll(() => failedCalls({ call: "cancel", status: "418", endpoint: "video" })).toBe(1);
      expect(failedCalls({ call: "cancel", status: "418", endpoint: "image" })).toBe(imageBefore);
    } finally {
      await videoEndpoint.close();
    }
  });

  it("a dropped connection is counted with the fixed word for a Runpod that couldn't be reached", async () => {
    const { step } = await userWithJob(fakes, "a lighthouse in fog");
    const before = failedCalls({ call: "status", status: "unreachable" });
    const beforeUnderAnyStatus = failedStatusCalls();
    fakes.runpod.script({ statuses: ["drop"] });

    await step();

    await expect.poll(() => failedCalls({ call: "status", status: "unreachable" })).toBe(before + 1);
    expect(failedStatusCalls(), "counted under one status only").toBe(beforeUnderAnyStatus + 1);
  });

  it("a call that succeeds after a retry counts nothing", async () => {
    const { user, job, step, finished } = await userWithJob(fakes, "a lighthouse in fog");
    const before = failedStatusCalls();
    fakes.runpod.script({ statuses: [UNAVAILABLE, completed(job.seed)] });

    await step();
    const afterTheStep = Date.now();

    expect(statusRequests(), "the failed attempt and the retry").toBe(2);
    await expect.poll(() => finished("completed")).toBe(1);
    await pushedSince(fakes, afterTheStep, user);
    expect(failedStatusCalls()).toBe(before);
  });

  it("a 404 on status, which the Job follower reads as result expired, is a failed Job and not a failed call", async () => {
    const { user, step, finished } = await userWithJob(fakes, "a lighthouse in fog");
    const before = failedStatusCalls();
    fakes.runpod.script({ statuses: [{ status: 404, body: { error: "job not found" } }] });

    await step();
    const afterTheStep = Date.now();

    await expect.poll(() => finished("failed")).toBe(1);
    await pushedSince(fakes, afterTheStep, user);
    expect(failedStatusCalls()).toBe(before);
  });

  it("a Job Runpod refuses at submit is counted with call run and adds nothing to Jobs finished", async () => {
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);
    const submitAJobRunpodRefuses = async () => {
      fakes.runpod.script({ run: UNAVAILABLE });
      const response = await browser.post("/api/jobs", { prompt: "a Job Runpod turns away" });
      expect(response.status).toBe(502);
    };

    const added = await addedByTheServerProcess({ call: "run", status: "503" }, submitAJobRunpodRefuses);
    await processPendingJobs({ userId: user.id });

    expect(added, "one refused Job adds one failed call").toBe(1);
    expect(fakes.grafana.counter(JOBS_FINISHED, { "user.id": user.id }), "Jobs finished for this User").toBeUndefined();
  });

  it("a cancel Runpod refuses is counted with call cancel and the status Runpod sent", async () => {
    const { browser, job } = await userWithJob(fakes, "a lighthouse in fog");
    const cancelAJobRunpodWontCancel = async () => {
      fakes.runpod.script({ cancel: { status: 400, body: { error: "no" } } });
      const response = await browser.post(`/api/jobs/${job.id}/cancel`);
      expect(response.status).toBe(502);
    };

    const added = await addedByTheServerProcess({ call: "cancel", status: "400" }, cancelAJobRunpodWontCancel);

    expect(added, "one refused cancel adds one failed call").toBe(1);
  });
});

describe("Job follower runs that failed, as Grafana Cloud receives them", () => {
  it("a run in which Jobs couldn't be followed adds one, however many Jobs those were", async () => {
    const { browser, step } = await userWithJob(fakes, "a lighthouse in fog");
    expect((await browser.post("/api/jobs", { prompt: "a second Job" })).status).toBe(201);
    const before = failedFollowerRuns();
    fakes.runpod.script({ statuses: [{ status: 500, body: { error: "oops" } }] });

    await step();
    const afterTheRun = Date.now();

    expect(statusRequests(), "two Jobs, each asked about four times").toBe(8);
    expect(await failedFollowerRunsPushedSince(afterTheRun)).toBe(before + 1);
  });

  it("a run that threw adds one", async () => {
    const before = failedFollowerRuns();

    await expect(processPendingJobs({ userId: "not a User id" })).rejects.toThrow("Couldn't list unfinished Jobs");
    const afterTheRun = Date.now();

    expect(await failedFollowerRunsPushedSince(afterTheRun)).toBe(before + 1);
  });

  it("a run that followed every Job adds nothing", async () => {
    const { user, job, step, finished } = await userWithJob(fakes, "a lighthouse in fog");
    const before = failedFollowerRuns();
    fakes.runpod.script({ statuses: [completed(job.seed)] });

    await step();
    const afterTheRun = Date.now();

    await expect.poll(() => finished("completed")).toBe(1);
    await pushedSince(fakes, afterTheRun, user);
    expect(failedFollowerRuns()).toBe(before);
  });
});
