import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { Browser, createUser } from "./app";
import { FakeGrafana } from "./fake-grafana";
import { FakeRunpod, status } from "./fake-runpod";

const JOBS_FINISHED = "jobs.finished";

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
  const response = await browser.post("/api/jobs", { prompt: "a red fox in snow" });
  expect(response.status).toBe(201);
  const step = () => processPendingJobs({ userId: user.id });
  const failedFor = (reason: string) => grafana.counter(JOBS_FINISHED, { "user.id": user.id, outcome: "failed", reason });
  const finishedInAnyWay = () => grafana.counter(JOBS_FINISHED, { "user.id": user.id });
  return { user, step, failedFor, finishedInAnyWay };
}

describe("a failed Job, as Grafana Cloud receives it, carries its reason", () => {
  it("failed on Runpod, when Runpod reports FAILED", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [status("FAILED", { error: "CUDA out of memory" })] });

    await step();

    await expect.poll(() => failedFor("failed_on_runpod")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("timed out on Runpod, when Runpod reports TIMED_OUT", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [status("TIMED_OUT")] });

    await step();

    await expect.poll(() => failedFor("timed_out")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("Worker error, when the Worker finishes with an error", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [status("COMPLETED", { output: { error: "width must be a multiple of 16" } })] });

    await step();

    await expect.poll(() => failedFor("worker_error")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("Worker error too, when the Worker finishes without an image", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [status("COMPLETED", { output: { prompt: "a red fox in snow" } })] });

    await step();

    await expect.poll(() => failedFor("worker_error")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("result expired, when Runpod no longer knows the Job", async () => {
    const { step, failedFor, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [{ status: 404, body: { error: "job not found" } }] });

    await step();

    await expect.poll(() => failedFor("result_expired")).toBe(1);
    expect(finishedInAnyWay(), "counted under one reason only").toBe(1);
  });

  it("never reached Runpod, when the follower gives up on a Job that was never sent", async () => {
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);
    runpod.script({ run: { status: 200, body: { status: "IN_QUEUE" }, delayMs: 2000 } });
    const creating = browser.post("/api/jobs", { prompt: "a Job on its way" });
    await expect.poll(() => runpod.requests.length, { timeout: 10_000 }).toBe(1);

    await processPendingJobs({ userId: user.id, now: Date.now() + 3 * 60_000 });

    await expect
      .poll(() => grafana.counter(JOBS_FINISHED, { "user.id": user.id, outcome: "failed", reason: "never_reached_runpod" }))
      .toBe(1);
    expect(grafana.counter(JOBS_FINISHED, { "user.id": user.id }), "counted under one reason only").toBe(1);
    await creating;
  });
});
