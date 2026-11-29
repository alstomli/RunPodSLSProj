import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { Browser, createUser } from "./app";
import { FakeGrafana } from "./fake-grafana";
import { FakeRunpod, status, type Reply } from "./fake-runpod";

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("metrics failures image")]);

const JOBS_FINISHED = "jobs.finished";

const RUNPOD_CALLS_FAILED = "runpod.calls.failed";

function completed(seed: number): Reply {
  return status("COMPLETED", {
    output: { image_base64: PNG.toString("base64"), prompt: "x", width: 1024, height: 1024, steps: 28, guidance: 3.5, seed },
  });
}

const FOLLOWER_RUNS_FAILED = "follower.runs.failed";

const UNAVAILABLE: Reply = { status: 503, body: { error: "unavailable" } };

let runpod: FakeRunpod;
let grafana: FakeGrafana;

beforeAll(async () => {
  runpod = await FakeRunpod.start(inject("runpodPort"));
  grafana = await FakeGrafana.start({ port: inject("grafanaPort") });
});

afterAll(async () => {
  await runpod.close();
  await grafana.close();
});

async function userWithJob() {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  runpod.script({});
  const response = await browser.post("/api/jobs", { prompt: "a lighthouse in fog" });
  expect(response.status).toBe(201);
  const job = await response.json();
  const step = () => processPendingJobs({ userId: user.id });
  const finished = (outcome: string) => grafana.counter(JOBS_FINISHED, { "user.id": user.id, outcome });
  return { user, browser, job, step, finished };
}

async function testProcessPushedSince(time: number, user: { id: string }) {
  await expect
    .poll(() => grafana.reportedAt(JOBS_FINISHED, { "user.id": user.id }), { message: "a push made after the given moment" })
    .toBeGreaterThan(time);
}

function failedStatusCalls() {
  return failedCalls({ call: "status" });
}

function failedCalls(labels: { call: string; status?: string }) {
  return grafana.counter(RUNPOD_CALLS_FAILED, labels) ?? 0;
}

async function addedByTheServerProcess(labels: { call: string; status: string }, failACall: () => Promise<void>) {
  await failACall();
  const afterTheFirstFailure = Date.now();
  await expect
    .poll(() => grafana.reportedAt(RUNPOD_CALLS_FAILED, labels), { message: "the server's running total, pushed after a first failure" })
    .toBeGreaterThan(afterTheFirstFailure);
  const before = failedCalls(labels);
  await failACall();
  await expect.poll(() => failedCalls(labels), { message: "the second failure arrives" }).toBeGreaterThan(before);
  return failedCalls(labels) - before;
}

function failedFollowerRuns() {
  return grafana.counter(FOLLOWER_RUNS_FAILED) ?? 0;
}

async function failedFollowerRunsPushedSince(time: number) {
  await expect
    .poll(() => grafana.reportedAt(FOLLOWER_RUNS_FAILED), { message: "a push made after the given moment" })
    .toBeGreaterThan(time);
  return failedFollowerRuns();
}

function statusRequests() {
  return runpod.requests.filter((request) => request.path.startsWith("/status/")).length;
}

describe("Failed calls to Runpod, as Grafana Cloud receives them", () => {
  it("a 503 on status through every retry is counted once, with call status and the HTTP status", async () => {
    const { step } = await userWithJob();
    const before = failedCalls({ call: "status", status: "503" });
    const beforeUnderAnyStatus = failedStatusCalls();
    runpod.script({ statuses: [UNAVAILABLE] });

    await step();

    expect(statusRequests(), "the first attempt and three retries").toBe(4);
    await expect.poll(() => failedCalls({ call: "status", status: "503" })).toBe(before + 1);
    expect(failedStatusCalls(), "counted under one status only").toBe(beforeUnderAnyStatus + 1);
  });

  it("a dropped connection is counted with the fixed word for a Runpod that couldn't be reached", async () => {
    const { step } = await userWithJob();
    const before = failedCalls({ call: "status", status: "unreachable" });
    const beforeUnderAnyStatus = failedStatusCalls();
    runpod.script({ statuses: ["drop"] });

    await step();

    await expect.poll(() => failedCalls({ call: "status", status: "unreachable" })).toBe(before + 1);
    expect(failedStatusCalls(), "counted under one status only").toBe(beforeUnderAnyStatus + 1);
  });

  it("a call that succeeds after a retry counts nothing", async () => {
    const { user, job, step, finished } = await userWithJob();
    const before = failedStatusCalls();
    runpod.script({ statuses: [UNAVAILABLE, completed(job.seed)] });

    await step();
    const afterTheStep = Date.now();

    expect(statusRequests(), "the failed attempt and the retry").toBe(2);
    await expect.poll(() => finished("completed")).toBe(1);
    await testProcessPushedSince(afterTheStep, user);
    expect(failedStatusCalls()).toBe(before);
  });

  it("a 404 on status, which the Job follower reads as result expired, is a failed Job and not a failed call", async () => {
    const { user, step, finished } = await userWithJob();
    const before = failedStatusCalls();
    runpod.script({ statuses: [{ status: 404, body: { error: "job not found" } }] });

    await step();
    const afterTheStep = Date.now();

    await expect.poll(() => finished("failed")).toBe(1);
    await testProcessPushedSince(afterTheStep, user);
    expect(failedStatusCalls()).toBe(before);
  });

  it("a Job Runpod refuses at submit is counted with call run and adds nothing to Jobs finished", async () => {
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);
    const submitAJobRunpodRefuses = async () => {
      runpod.script({ run: UNAVAILABLE });
      const response = await browser.post("/api/jobs", { prompt: "a Job Runpod turns away" });
      expect(response.status).toBe(502);
    };

    const added = await addedByTheServerProcess({ call: "run", status: "503" }, submitAJobRunpodRefuses);
    await processPendingJobs({ userId: user.id });

    expect(added, "one refused Job adds one failed call").toBe(1);
    expect(grafana.counter(JOBS_FINISHED, { "user.id": user.id }), "Jobs finished for this User").toBeUndefined();
  });

  it("a cancel Runpod refuses is counted with call cancel and the status Runpod sent", async () => {
    const { browser, job } = await userWithJob();
    const cancelAJobRunpodWontCancel = async () => {
      runpod.script({ cancel: { status: 400, body: { error: "no" } } });
      const response = await browser.post(`/api/jobs/${job.id}/cancel`);
      expect(response.status).toBe(502);
    };

    const added = await addedByTheServerProcess({ call: "cancel", status: "400" }, cancelAJobRunpodWontCancel);

    expect(added, "one refused cancel adds one failed call").toBe(1);
  });
});

describe("Job follower runs that failed, as Grafana Cloud receives them", () => {
  it("a run in which Jobs couldn't be followed adds one, however many Jobs those were", async () => {
    const { browser, step } = await userWithJob();
    expect((await browser.post("/api/jobs", { prompt: "a second Job" })).status).toBe(201);
    const before = failedFollowerRuns();
    runpod.script({ statuses: [{ status: 500, body: { error: "oops" } }] });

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
    const { user, job, step, finished } = await userWithJob();
    const before = failedFollowerRuns();
    runpod.script({ statuses: [completed(job.seed)] });

    await step();
    const afterTheRun = Date.now();

    await expect.poll(() => finished("completed")).toBe(1);
    await testProcessPushedSince(afterTheRun, user);
    expect(failedFollowerRuns()).toBe(before);
  });
});
