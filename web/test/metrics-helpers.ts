import { afterAll, beforeAll, expect, inject } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { METRICS } from "@/lib/metrics";
import { Browser, createUser } from "./app";
import { FakeGrafana } from "./fake-grafana";
import { FakeRunpod, status, type Reply } from "./fake-runpod";

export const JOBS_FINISHED = METRICS.jobsFinished.name;
export const JOBS_REFUSED = METRICS.jobsRefused.name;
export const SITE_LIMIT = METRICS.siteLimit.name;
export const SITE_JOBS_COUNTED = METRICS.siteJobsCounted.name;
export const SITE_VIDEO_LIMIT = METRICS.siteVideoLimit.name;
export const SITE_VIDEOS_COUNTED = METRICS.siteVideosCounted.name;
export const WAIT = METRICS.jobWait.name;
export const RUN_TIME = METRICS.jobRun.name;
export const RUNPOD_CALLS_FAILED = METRICS.runpodCallsFailed.name;
export const FOLLOWER_RUNS_FAILED = METRICS.followerRunsFailed.name;

export const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("metrics image")]);

export function completed(seed: number, extra: Record<string, unknown> = {}): Reply {
  return status("COMPLETED", {
    output: { image_base64: PNG.toString("base64"), prompt: "x", width: 1024, height: 1024, steps: 28, guidance: 3.5, seed },
    ...extra,
  });
}

export class Fakes {
  runpod!: FakeRunpod;
  grafana!: FakeGrafana;
}

export function fakesForThisFile(): Fakes {
  const fakes = new Fakes();
  beforeAll(async () => {
    fakes.runpod = await FakeRunpod.start(inject("runpodPort"));
    fakes.grafana = await FakeGrafana.start({ port: inject("grafanaPort") });
  });
  afterAll(async () => {
    await fakes.runpod.close();
    await fakes.grafana.close();
  });
  return fakes;
}

export async function pushedSince({ grafana }: Fakes, time: number, user: { id: string }) {
  await expect
    .poll(() => grafana.reportedAt(JOBS_FINISHED, { "user.id": user.id }), { message: "a push made after the given moment" })
    .toBeGreaterThan(time);
}

export async function userWithJob(fakes: Fakes, prompt = "a red fox in snow") {
  const { runpod, grafana } = fakes;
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
  return { user, browser, job, step, finished, finishedInAnyWay };
}
