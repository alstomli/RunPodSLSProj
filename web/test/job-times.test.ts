import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { Browser, createUser, serviceSupabase } from "./app";
import { FakeGrafana } from "./fake-grafana";
import { FakeRunpod, status } from "./fake-runpod";

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("job times image")]);

const JOBS_FINISHED = "jobs.finished";
const WAIT = "job.wait";
const RUN_TIME = "job.run";

const RUNPOD_DOCUMENTED_STATUS_REPLY = { delayTime: 31618, executionTime: 1437 };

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

function completedWith(seed: number, figures: Record<string, unknown>) {
  return status("COMPLETED", {
    output: { image_base64: PNG.toString("base64"), prompt: "x", width: 1024, height: 1024, steps: 28, guidance: 3.5, seed },
    ...figures,
  });
}

function recorded(metric: string) {
  const histogram = grafana.histogram(metric);
  const upTo = (seconds: number) => histogram?.buckets.find((bucket) => bucket.upTo === seconds)?.count ?? 0;
  return { count: histogram?.count ?? 0, sum: histogram?.sum ?? 0, upTo };
}

async function userWithJob() {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  runpod.script({});
  const response = await browser.post("/api/jobs", { prompt: "a slow heron" });
  expect(response.status).toBe(201);
  const job = await response.json();
  const step = () => processPendingJobs({ userId: user.id });
  const pushedAfterFinishing = async () => {
    await expect.poll(() => grafana.counter(JOBS_FINISHED, { "user.id": user.id }), { message: "the finished Job reached Grafana Cloud" }).toBe(1);
    const afterFinishing = Date.now();
    await expect
      .poll(() => grafana.reportedAt(JOBS_FINISHED, { "user.id": user.id }), { message: "a push made after the Job finished" })
      .toBeGreaterThan(afterFinishing);
  };
  const row = async () => {
    const { data } = await serviceSupabase().from("images").select("status").eq("id", job.id).single();
    return data;
  };
  return { user, job, step, pushedAfterFinishing, row };
}

describe("Wait and run time, as Grafana Cloud receives them", () => {
  it("a finished Job whose status reply carries both figures adds one observation to each, in seconds", async () => {
    const { job, step } = await userWithJob();
    const waitBefore = recorded(WAIT);
    const runBefore = recorded(RUN_TIME);
    runpod.script({ statuses: [status("IN_PROGRESS"), completedWith(job.seed, RUNPOD_DOCUMENTED_STATUS_REPLY)] });

    await step();
    await step();

    await expect.poll(() => recorded(WAIT).count, { message: "Wait observations" }).toBe(waitBefore.count + 1);
    await expect.poll(() => recorded(RUN_TIME).count, { message: "run time observations" }).toBe(runBefore.count + 1);
    expect(recorded(WAIT).sum - waitBefore.sum, "31618 ms of Wait is 31.618 seconds").toBeCloseTo(31.618, 6);
    expect(recorded(RUN_TIME).sum - runBefore.sum, "1437 ms of run time is 1.437 seconds").toBeCloseTo(1.437, 6);
    expect(recorded(WAIT).upTo(60) - waitBefore.upTo(60), "31.618 s falls in the bucket up to 60 s").toBe(1);
    expect(recorded(WAIT).upTo(30) - waitBefore.upTo(30), "and not in the bucket up to 30 s").toBe(0);
    expect(recorded(RUN_TIME).upTo(2) - runBefore.upTo(2), "1.437 s falls in the bucket up to 2 s").toBe(1);
    expect(recorded(RUN_TIME).upTo(1) - runBefore.upTo(1), "and not in the bucket up to 1 s").toBe(0);
  });

  it("has buckets from 1 second to 10 minutes", () => {
    const bounds = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600, Infinity];

    expect(grafana.histogram(WAIT)?.buckets.map((bucket) => bucket.upTo)).toEqual(bounds);
    expect(grafana.histogram(RUN_TIME)?.buckets.map((bucket) => bucket.upTo)).toEqual(bounds);
  });

  it("carries no User id and no other label", () => {
    expect(grafana.labelNames(WAIT)).toEqual([]);
    expect(grafana.labelNames(RUN_TIME)).toEqual([]);
  });

  it("a reply with only the run time records no Wait, and the Job is still followed to its end", async () => {
    const { job, step, pushedAfterFinishing, row } = await userWithJob();
    const waitBefore = recorded(WAIT);
    const runBefore = recorded(RUN_TIME);
    runpod.script({ statuses: [completedWith(job.seed, { executionTime: 2500 })] });

    await step();

    await expect.poll(() => recorded(RUN_TIME).count, { message: "run time observations" }).toBe(runBefore.count + 1);
    expect(recorded(RUN_TIME).sum - runBefore.sum).toBeCloseTo(2.5, 6);
    await pushedAfterFinishing();
    expect(recorded(WAIT).count, "Wait observations").toBe(waitBefore.count);
    expect(await row()).toEqual({ status: "completed" });
  });

  it("a reply with neither figure records nothing, and the Job is still followed to its end", async () => {
    const { job, step, pushedAfterFinishing, row } = await userWithJob();
    const waitBefore = recorded(WAIT);
    const runBefore = recorded(RUN_TIME);
    runpod.script({ statuses: [completedWith(job.seed, {})] });

    await step();

    await pushedAfterFinishing();
    expect(recorded(WAIT).count, "Wait observations").toBe(waitBefore.count);
    expect(recorded(RUN_TIME).count, "run time observations").toBe(runBefore.count);
    expect(await row()).toEqual({ status: "completed" });
  });

  it("a figure that isn't a number of zero or more is treated as missing", async () => {
    const { job, step, pushedAfterFinishing, row } = await userWithJob();
    const waitBefore = recorded(WAIT);
    const runBefore = recorded(RUN_TIME);
    runpod.script({ statuses: [completedWith(job.seed, { delayTime: "31618", executionTime: -1437 })] });

    await step();

    await pushedAfterFinishing();
    expect(recorded(WAIT).count, "Wait observations").toBe(waitBefore.count);
    expect(recorded(RUN_TIME).count, "run time observations").toBe(runBefore.count);
    expect(await row()).toEqual({ status: "completed" });
  });

  it("a Job that failed on Runpod records the figures its reply carries", async () => {
    const { step } = await userWithJob();
    const waitBefore = recorded(WAIT);
    const runBefore = recorded(RUN_TIME);
    runpod.script({ statuses: [status("FAILED", { error: "CUDA out of memory", delayTime: 4000, executionTime: 800 })] });

    await step();

    await expect.poll(() => recorded(WAIT).count, { message: "Wait observations" }).toBe(waitBefore.count + 1);
    expect(recorded(RUN_TIME).count, "run time observations").toBe(runBefore.count + 1);
  });

  it("stepping again and copies racing over one Job record its figures once", async () => {
    const { job, step, pushedAfterFinishing } = await userWithJob();
    const waitBefore = recorded(WAIT);
    const runBefore = recorded(RUN_TIME);
    runpod.script({ statuses: [completedWith(job.seed, RUNPOD_DOCUMENTED_STATUS_REPLY)] });

    await Promise.all([step(), step(), step()]);
    await step();

    await pushedAfterFinishing();
    expect(recorded(WAIT).count, "Wait observations").toBe(waitBefore.count + 1);
    expect(recorded(RUN_TIME).count, "run time observations").toBe(runBefore.count + 1);
  });
});
