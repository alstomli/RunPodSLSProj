import { describe, expect, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { FAILURE_REASONS, METRICS } from "@/lib/metrics";
import { Browser, createUser } from "./app";
import { status } from "./fake-runpod";
import { fakesForThisFile, JOBS_FINISHED, PNG, userWithJob as userWithAJob } from "./metrics-helpers";

const FIVE_REASONS = ["failed_on_runpod", "never_reached_runpod", "result_expired", "timed_out", "worker_error"];

const fakes = fakesForThisFile();

async function userWithJob() {
  const { user, step, finishedInAnyWay } = await userWithAJob(fakes);
  const failedFor = (reason: string) => fakes.grafana.counter(JOBS_FINISHED, { "user.id": user.id, outcome: "failed", reason });
  const reasons = () => fakes.grafana.labelValues(JOBS_FINISHED, "reason", { "user.id": user.id });
  return { user, step, failedFor, finishedInAnyWay, reasons };
}

describe("a failed Job, as Grafana Cloud receives it, carries its reason", () => {
  it("failed on Runpod, when Runpod reports FAILED", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    fakes.runpod.script({ statuses: [status("FAILED", { error: "CUDA out of memory" })] });

    await step();

    await expect.poll(() => failedFor("failed_on_runpod")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("timed out on Runpod, when Runpod reports TIMED_OUT", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    fakes.runpod.script({ statuses: [status("TIMED_OUT")] });

    await step();

    await expect.poll(() => failedFor("timed_out")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("Worker error, when the Worker finishes with an error", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    fakes.runpod.script({ statuses: [status("COMPLETED", { output: { error: "width must be a multiple of 16" } })] });

    await step();

    await expect.poll(() => failedFor("worker_error")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("Worker error too, when the Worker finishes without an image", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    fakes.runpod.script({ statuses: [status("COMPLETED", { output: { prompt: "a red fox in snow" } })] });

    await step();

    await expect.poll(() => failedFor("worker_error")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("result expired, when Runpod no longer knows the Job", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    fakes.runpod.script({ statuses: [{ status: 404, body: { error: "job not found" } }] });

    await step();

    await expect.poll(() => failedFor("result_expired")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("never reached Runpod, when the follower gives up on a Job that was never sent", async () => {
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);
    fakes.runpod.script({ run: { status: 200, body: { status: "IN_QUEUE" }, delayMs: 2000 } });
    const creating = browser.post("/api/jobs", { prompt: "a Job on its way" });
    await expect.poll(() => fakes.runpod.requests.length, { timeout: 10_000 }).toBe(1);

    await processPendingJobs({ userId: user.id, now: Date.now() + 3 * 60_000 });

    await expect
      .poll(() => fakes.grafana.counter(JOBS_FINISHED, { "user.id": user.id, outcome: "failed", reason: "never_reached_runpod" }))
      .toBe(1);
    expect(fakes.grafana.counter(JOBS_FINISHED, { "user.id": user.id }), "counted under one reason only").toBe(1);
    await creating;
  });
});

describe("the reason on a failed Job", () => {
  it("is one of the five whatever the error says, and the error's text is never pushed", async () => {
    const errors = {
      FAILED: "CUDA ran out of memory at step 7",
      TIMED_OUT: "the executor gave up after 600 seconds",
      COMPLETED: "width must be a multiple of 16",
    };
    const failed = await userWithJob();
    fakes.runpod.script({ statuses: [status("FAILED", { error: errors.FAILED })] });
    await failed.step();
    const timedOut = await userWithJob();
    fakes.runpod.script({ statuses: [status("TIMED_OUT", { error: JSON.stringify({ error_message: errors.TIMED_OUT }) })] });
    await timedOut.step();
    const workerError = await userWithJob();
    fakes.runpod.script({ statuses: [status("COMPLETED", { output: { error: errors.COMPLETED } })] });
    await workerError.step();

    await expect.poll(() => workerError.finishedInAnyWay()).toBe(1);
    expect(failed.reasons()).toEqual(["failed_on_runpod"]);
    expect(timedOut.reasons()).toEqual(["timed_out"]);
    expect(workerError.reasons()).toEqual(["worker_error"]);
    for (const reason of fakes.grafana.labelValues(JOBS_FINISHED, "reason")) expect(FIVE_REASONS).toContain(reason);
    const everything = fakes.grafana.pushes.map((push) => push.text).join("\n");
    for (const text of Object.values(errors)) expect(everything, `"${text}" in a push`).not.toContain(text);
  });

  it("is offered by the metrics module as exactly the five", () => {
    expect([...FAILURE_REASONS].sort()).toEqual(FIVE_REASONS);
    expect(METRICS.jobsFinished.labels.reason).toBe(FAILURE_REASONS);
  });
});

describe("a Job that didn't fail carries no reason", () => {
  it("when it completed", async () => {
    const { step, reasons, finishedInAnyWay } = await userWithJob();
    fakes.runpod.script({ statuses: [status("COMPLETED", { output: { image_base64: PNG.toString("base64") } })] });

    await step();

    await expect.poll(() => finishedInAnyWay()).toBe(1);
    expect(reasons()).toEqual([]);
  });

  it("when it was cancelled, even if Runpod sends an error with it", async () => {
    const { step, reasons, finishedInAnyWay } = await userWithJob();
    fakes.runpod.script({ statuses: [status("CANCELLED", { error: "cancelled by the User" })] });

    await step();

    await expect.poll(() => finishedInAnyWay()).toBe(1);
    expect(reasons()).toEqual([]);
  });
});
