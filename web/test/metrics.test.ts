import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { recordJobFinished } from "@/lib/metrics";
import { Browser, createUser } from "./app";
import { FakeGrafana, TEST_GRAFANA } from "./fake-grafana";
import { FakeRunpod, status, type Reply } from "./fake-runpod";

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("metrics image")]);

const JOBS_FINISHED = "jobs.finished";

function completed(seed: number): Reply {
  return status("COMPLETED", {
    output: { image_base64: PNG.toString("base64"), prompt: "x", width: 1024, height: 1024, steps: 28, guidance: 3.5, seed },
  });
}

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

async function userWithJob(prompt = "a red fox in snow") {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  runpod.script({});
  const response = await browser.post("/api/jobs", { prompt });
  expect(response.status).toBe(201);
  const job = await response.json();
  const step = () => processPendingJobs({ userId: user.id });
  const finished = (outcome: string) => grafana.counter(JOBS_FINISHED, { "user.id": user.id, outcome });
  const finishedInAnyWay = () => grafana.counter(JOBS_FINISHED, { "user.id": user.id });
  return { user, browser, job, prompt, step, finished, finishedInAnyWay };
}

async function pushedSince(time: number, user: { id: string }) {
  await expect
    .poll(() => grafana.reportedAt(JOBS_FINISHED, { "user.id": user.id }), { message: "a push made after the given moment" })
    .toBeGreaterThan(time);
}

describe("Jobs finished, as Grafana Cloud receives them", () => {
  it("a completed Job adds one for its User with outcome completed", async () => {
    const { job, step, finished, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [status("IN_PROGRESS"), completed(job.seed)] });

    await step();
    await step();

    await expect.poll(() => finished("completed")).toBe(1);
    expect(finishedInAnyWay(), "counted under one outcome only").toBe(1);
  });

  it("a cancelled Job is counted with outcome cancelled", async () => {
    const { step, finished, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [status("CANCELLED")] });

    await step();

    await expect.poll(() => finished("cancelled")).toBe(1);
    expect(finishedInAnyWay(), "counted under one outcome only").toBe(1);
  });

  it("a failed Job is counted with outcome failed", async () => {
    const { step, finished, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [status("FAILED", { error: "CUDA out of memory" })] });

    await step();

    await expect.poll(() => finished("failed")).toBe(1);
    expect(finishedInAnyWay(), "counted under one outcome only").toBe(1);
  });

  it("a Job that never reached Runpod is counted as failed when the follower gives up on it", async () => {
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);
    runpod.script({ run: { status: 200, body: { status: "IN_QUEUE" }, delayMs: 2000 } });
    const creating = browser.post("/api/jobs", { prompt: "a Job on its way" });
    await expect.poll(() => runpod.requests.length, { timeout: 10_000 }).toBe(1);
    const later = Date.now() + 3 * 60_000;

    await processPendingJobs({ userId: user.id, now: later });
    await processPendingJobs({ userId: user.id, now: later });

    await expect.poll(() => grafana.counter(JOBS_FINISHED, { "user.id": user.id, outcome: "failed" })).toBe(1);
    await creating;
    const afterTheRouteGaveUp = Date.now();
    await pushedSince(afterTheRouteGaveUp, user);
    expect(grafana.counter(JOBS_FINISHED, { "user.id": user.id }), "the second run and the route count nothing more").toBe(1);
  });

  it("stepping the follower again over a finished Job counts nothing more", async () => {
    const { user, job, step, finished, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [completed(job.seed)] });
    await step();
    await expect.poll(() => finished("completed")).toBe(1);

    await step();
    await step();
    const afterTheExtraSteps = Date.now();

    await pushedSince(afterTheExtraSteps, user);
    expect(finishedInAnyWay()).toBe(1);
  });

  it("two copies racing over the same Job count it once between them", async () => {
    const { user, job, step, finishedInAnyWay } = await userWithJob();
    runpod.script({ statuses: [completed(job.seed)] });

    await Promise.all([step(), step(), step()]);
    const afterTheRace = Date.now();

    await pushedSince(afterTheRace, user);
    expect(finishedInAnyWay()).toBe(1);
  });
});

describe("what a push carries", () => {
  it("has the credentials header, the service's name and one instance id for this copy of the app", async () => {
    const { step, finished } = await userWithJob();
    runpod.script({ statuses: [status("CANCELLED")] });
    await step();
    await expect.poll(() => finished("cancelled")).toBe(1);

    const pushes = grafana.pushes.filter((push) => push.metrics.includes(JOBS_FINISHED));
    expect(grafana.refused, "pushes without the right credentials or path").toEqual([]);
    for (const push of pushes) {
      expect(push.path).toBe(TEST_GRAFANA.pushPath);
      expect(push.authorization).toBe(TEST_GRAFANA.authorization);
      expect(push.contentType).toBe("application/json");
      expect(push.serviceName).toBe("runpodslsproj-web");
    }
    const instanceIds = new Set(pushes.map((push) => push.instanceId));
    expect(instanceIds.size, "every push from this process names the same copy").toBe(1);
    expect([...instanceIds][0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("keeps the same instance id when the follower module is loaded again", async () => {
    const { user, job, finished } = await userWithJob();
    runpod.script({ statuses: [completed(job.seed)] });
    vi.resetModules();
    const reloaded = await import("@/lib/follower");

    await reloaded.processPendingJobs({ userId: user.id });

    await expect.poll(() => finished("completed")).toBe(1);
    const instanceIds = new Set(grafana.pushes.filter((push) => push.metrics.includes(JOBS_FINISHED)).map((push) => push.instanceId));
    expect(instanceIds.size).toBe(1);
  });

  it("holds no email, prompt, Image id or Runpod Job id", async () => {
    const prompt = "a very private heron at dusk";
    const { user, job, step, finished } = await userWithJob(prompt);
    runpod.script({ statuses: [completed(job.seed)] });
    await step();
    await expect.poll(() => finished("completed")).toBe(1);

    const runpodJobId = runpod.requests.find((request) => request.path.startsWith("/status/"))?.path.replace("/status/", "");
    expect(runpodJobId, "the Runpod Job id the follower asked about").toMatch(/^job-/);
    const everything = grafana.pushes.map((push) => push.text).join("\n");
    expect(everything, "the pushes under test name the User by id").toContain(user.id);
    for (const secret of [user.email, "example.test", prompt, "heron", job.id, runpodJobId ?? ""]) {
      expect(everything, `"${secret}" in a push`).not.toContain(secret);
    }
  });

  it("is not folded into an overflow series when more than 2,000 Users have finished Jobs", async () => {
    const users = Array.from({ length: 2_100 }, () => randomUUID());

    for (const userId of users) recordJobFinished(userId, "completed");

    const last = users[users.length - 1];
    await expect.poll(() => grafana.counter(JOBS_FINISHED, { "user.id": last, outcome: "completed" })).toBe(1);
    expect(grafana.counter(JOBS_FINISHED, { "user.id": users[0], outcome: "completed" })).toBe(1);
  });
});
