import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { startMetrics } from "@/lib/metrics";
import { field, trustedJson } from "@/lib/utils/unknown";
import { Browser, createUser, serviceSupabase } from "./app";
import { FakeRunpod, status } from "./fake-runpod";
import { LOCAL_SITE_LIMIT } from "./global-setup";
import {
  fakesForThisFile,
  JOBS_FINISHED,
  JOBS_REFUSED,
  PNG,
  RUN_TIME,
  RUNPOD_CALLS_FAILED,
  SITE_JOBS_COUNTED,
  SITE_LIMIT,
  SITE_VIDEO_LIMIT,
  SITE_VIDEOS_COUNTED,
  WAIT,
} from "./metrics-helpers";

const MP4 = fs.readFileSync(path.join(__dirname, "..", "scripts", "demo-video.mp4"));

const HOUR = 60 * 60_000;
const USER_VIDEO_LIMIT = 3;

const fakes = fakesForThisFile();
let videoEndpoint: FakeRunpod;

beforeAll(async () => {
  startMetrics();
  videoEndpoint = await FakeRunpod.start(inject("videoRunpodPort"));
});

afterAll(async () => {
  await videoEndpoint.close();
});

async function userWithImage() {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  fakes.runpod.script({});
  const created = await browser.post("/api/jobs", { prompt: "a lighthouse at dusk" });
  expect(created.status).toBe(201);
  const image: { id: string; seed: number } = await created.json();
  fakes.runpod.script({ statuses: [status("COMPLETED", { output: { image_base64: PNG.toString("base64"), seed: image.seed } })] });
  await processPendingJobs({ userId: user.id });
  const makeVideo = (prompt = "the waves roll in") => browser.post("/api/videos", { sourceImageId: image.id, prompt });
  return { user, browser, image, makeVideo };
}

function videoCompleted(seed: number, extra: Record<string, unknown> = {}) {
  return status("COMPLETED", {
    ...extra,
    output: { width: 928, height: 928, frames: 121, fps: 24, seed, size_bytes: MP4.length },
  });
}

async function userWithVideo() {
  const made = await userWithImage();
  videoEndpoint.script({});
  const response = await made.makeVideo();
  expect(response.status).toBe(201);
  const video: { id: string; seed: number } = await response.json();
  const run = videoEndpoint.requests.filter((request) => request.path === "/run").at(-1);
  const uploadUrl = String(trustedJson<Record<string, unknown>>(field(run?.body, "input")).upload_url);
  const upload = () => fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": "video/mp4" }, body: new Uint8Array(MP4) });
  const step = () => processPendingJobs({ userId: made.user.id });
  const finished = (labels: Record<string, string>) => fakes.grafana.counter(JOBS_FINISHED, { "user.id": made.user.id, ...labels });
  return { ...made, video, upload, step, finished };
}

describe("Video Jobs finished, as Grafana Cloud receives them", () => {
  it("a completed Video adds one with endpoint video for its User, apart from the Image's own count", async () => {
    const { video, upload, step, finished } = await userWithVideo();
    await expect.poll(() => finished({ outcome: "completed", endpoint: "image" })).toBe(1);
    expect((await upload()).ok).toBe(true);
    videoEndpoint.script({ statuses: [videoCompleted(video.seed)] });

    await step();

    await expect.poll(() => finished({ outcome: "completed", endpoint: "video" })).toBe(1);
    expect(finished({ outcome: "completed", endpoint: "image" }), "the Image's own count is untouched").toBe(1);
  });

  it("a Video failed on Runpod adds one failed with its reason, and a cancelled one adds one cancelled, both with endpoint video", async () => {
    const failing = await userWithVideo();
    videoEndpoint.script({ statuses: [status("FAILED", { error: "CUDA out of memory" })] });
    await failing.step();
    await expect.poll(() => failing.finished({ outcome: "failed", reason: "failed_on_runpod", endpoint: "video" })).toBe(1);

    const cancelled = await userWithVideo();
    videoEndpoint.script({ statuses: [status("CANCELLED")] });
    await cancelled.step();
    await expect.poll(() => cancelled.finished({ outcome: "cancelled", endpoint: "video" })).toBe(1);
  });

  it("a Video whose MP4 never arrived is a worker_error with endpoint video", async () => {
    const { video, step, finished } = await userWithVideo();
    videoEndpoint.script({ statuses: [videoCompleted(video.seed)] });

    await step();

    await expect.poll(() => finished({ outcome: "failed", reason: "worker_error", endpoint: "video" })).toBe(1);
  });

  it("a Video's Wait and run time are recorded with endpoint video and nothing is added under image", async () => {
    const { video, upload, step } = await userWithVideo();
    const observations = (metric: string, endpoint: string) => fakes.grafana.histogram(metric, { endpoint })?.count ?? 0;
    const videoWaitBefore = observations(WAIT, "video");
    const videoRunBefore = observations(RUN_TIME, "video");
    const imageWaitBefore = observations(WAIT, "image");
    expect((await upload()).ok).toBe(true);
    videoEndpoint.script({ statuses: [videoCompleted(video.seed, { delayTime: 31618, executionTime: 1437 })] });

    await step();

    await expect.poll(() => observations(WAIT, "video")).toBe(videoWaitBefore + 1);
    await expect.poll(() => observations(RUN_TIME, "video")).toBe(videoRunBefore + 1);
    expect(observations(WAIT, "image"), "nothing for the Image Endpoint").toBe(imageWaitBefore);
  });

  it("a Video Job Runpod refuses counts a failed call to run with endpoint video and no finished Video", async () => {
    const { user, makeVideo } = await userWithImage();
    const failedRuns = (endpoint = "video") => fakes.grafana.counter(RUNPOD_CALLS_FAILED, { endpoint, call: "run", status: "400" }) ?? 0;
    const before = failedRuns();
    const imageBefore = failedRuns("image");
    videoEndpoint.script({ run: { status: 400, body: { error: "bad input" } } });

    expect((await makeVideo()).status).toBe(502);

    await expect.poll(() => failedRuns()).toBe(before + 1);
    expect(failedRuns("image"), "apart from the Image Endpoint's").toBe(imageBefore);
    expect(fakes.grafana.counter(JOBS_FINISHED, { "user.id": user.id, endpoint: "video" })).toBeUndefined();
  });
});

describe("Video Jobs refused, as Grafana Cloud receives them", () => {
  it("a Video past the User Video limit adds one refused with limit user and endpoint video", async () => {
    const { user, makeVideo } = await userWithImage();
    const rows = Array.from({ length: USER_VIDEO_LIMIT }, (_, i) => {
      const createdAt = new Date(Date.now() - 23 * HOUR + i * 60_000).toISOString();
      return {
        id: randomUUID(),
        user_id: user.id,
        runpod_job_id: `video-past-${randomUUID()}`,
        status: "cancelled",
        error: "Cancelled.",
        prompt: "a past Video",
        seed: 1,
        created_at: createdAt,
        finished_at: createdAt,
      };
    });
    expect((await serviceSupabase().from("videos").insert(rows)).error).toBeNull();
    videoEndpoint.script({});

    expect((await makeVideo("one too many")).status).toBe(429);

    await expect.poll(() => fakes.grafana.counter(JOBS_REFUSED, { "user.id": user.id, limit: "user", endpoint: "video" })).toBe(1);
    expect(fakes.grafana.labelValues(JOBS_REFUSED, "endpoint", { "user.id": user.id })).toEqual(["video"]);
  });
});

describe("Site limit usage, as Grafana Cloud receives it", () => {
  async function pushedAfter(metric: string, time: number) {
    await expect
      .poll(() => fakes.grafana.reportedAt(metric), { message: `${metric} pushed again after the Job was stored` })
      .toBeGreaterThan(time);
  }

  it("reports the configured Site limit and Site Video limit", async () => {
    await expect.poll(() => fakes.grafana.gauge(SITE_LIMIT)).toBe(LOCAL_SITE_LIMIT);
    await expect.poll(() => fakes.grafana.gauge(SITE_VIDEO_LIMIT)).toBe(LOCAL_SITE_LIMIT);
  });

  it("pushes the Jobs counted against the Site limit again once a Job is created, counting at least that one", async () => {
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);
    fakes.runpod.script({});

    const response = await browser.post("/api/jobs", { prompt: "one more Job for the site" });

    expect(response.status).toBe(201);
    await pushedAfter(SITE_JOBS_COUNTED, Date.now());
    const counted = fakes.grafana.gauge(SITE_JOBS_COUNTED);
    expect(Number.isInteger(counted), "a whole number").toBe(true);
    expect(counted, "the Job just created is inside the 24-hour window").toBeGreaterThanOrEqual(1);
  });

  it("pushes the Video Jobs counted against the Site Video limit again once a Video is created, counting at least that one", async () => {
    const { makeVideo } = await userWithImage();
    videoEndpoint.script({});

    expect((await makeVideo("one more Video for the site")).status).toBe(201);

    await pushedAfter(SITE_VIDEOS_COUNTED, Date.now());
    const counted = fakes.grafana.gauge(SITE_VIDEOS_COUNTED);
    expect(Number.isInteger(counted), "a whole number").toBe(true);
    expect(counted, "the Video just created is inside the 24-hour window").toBeGreaterThanOrEqual(1);
  });

  it("carries no label on any of the four values", async () => {
    await expect.poll(() => fakes.grafana.labelNames(SITE_JOBS_COUNTED)).toEqual([]);
    await expect.poll(() => fakes.grafana.labelNames(SITE_VIDEOS_COUNTED)).toEqual([]);
    expect(fakes.grafana.labelNames(SITE_LIMIT)).toEqual([]);
    expect(fakes.grafana.labelNames(SITE_VIDEO_LIMIT)).toEqual([]);
  });
});
