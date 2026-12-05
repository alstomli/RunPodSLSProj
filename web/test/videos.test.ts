import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { field, trustedJson } from "@/lib/utils/unknown";
import type { VideoView } from "@/lib/video-view";
import { Browser, createUser, supabaseAs, type TestUser } from "./app";
import { FakeRunpod, status, type Reply } from "./fake-runpod";

const MP4 = fs.readFileSync(path.join(__dirname, "..", "scripts", "demo-video.mp4"));

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("a Source Image")]);

let imageEndpoint: FakeRunpod;
let videoEndpoint: FakeRunpod;

beforeAll(async () => {
  imageEndpoint = await FakeRunpod.start(inject("runpodPort"));
  videoEndpoint = await FakeRunpod.start(inject("videoRunpodPort"));
});

afterAll(async () => {
  await imageEndpoint.close();
  await videoEndpoint.close();
});

type ImageView = { id: string; prompt: string; seed: number; status: string };

async function signedIn() {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  return { user, browser };
}

async function completedImage(user: TestUser, browser: Browser, prompt = "a lighthouse at dusk"): Promise<ImageView> {
  imageEndpoint.script({});
  const created = await browser.post("/api/jobs", { prompt });
  expect(created.status).toBe(201);
  const image: ImageView = await created.json();
  imageEndpoint.script({
    statuses: [status("COMPLETED", { output: { image_base64: PNG.toString("base64"), seed: image.seed } })],
  });
  await processPendingJobs({ userId: user.id });
  return (await browser.get(`/api/jobs/${image.id}`)).json();
}

function lastVideoInput() {
  const run = videoEndpoint.requests.filter((r) => r.path === "/run").at(-1);
  expect(run, "a /run on the Video Endpoint").toBeTruthy();
  return trustedJson<Record<string, unknown>>(field(run?.body, "input"));
}

async function upload(uploadUrl: string, bytes: Buffer = MP4, contentType = "video/mp4") {
  return fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": contentType }, body: new Uint8Array(bytes) });
}

function videoCompleted(seed: number, extra: Record<string, unknown> = {}): Reply {
  return status("COMPLETED", {
    output: { width: 928, height: 928, frames: 121, fps: 24, seed, prompt: "x", size_bytes: MP4.length, ...extra },
  });
}

async function userWithVideo(prompt = "the waves roll in") {
  const { user, browser } = await signedIn();
  const image = await completedImage(user, browser);
  videoEndpoint.script({});
  const response = await browser.post("/api/videos", { sourceImageId: image.id, prompt });
  expect(response.status).toBe(201);
  const video: VideoView = await response.json();
  const uploadUrl = String(lastVideoInput().upload_url);
  const playTheWorker = (bytes?: Buffer, contentType?: string) => upload(uploadUrl, bytes, contentType);
  const step = () => processPendingJobs({ userId: user.id });
  const view = async (): Promise<VideoView> => (await browser.get(`/api/videos/${video.id}`)).json();
  return { user, browser, image, video, uploadUrl, playTheWorker, step, view };
}

describe("making a Video from a Gallery Image", () => {
  it("submits the Source Image to the Video Endpoint, and once the Worker has uploaded the MP4 the Video is completed and served", async () => {
    const { browser, image, video, playTheWorker, step, view } = await userWithVideo("the waves roll in");

    expect(video).toMatchObject({ status: "pending", prompt: "the waves roll in", sourceImageId: image.id });
    const input = lastVideoInput();
    expect(Object.keys(input).sort()).toEqual(["image_base64", "prompt", "seed", "upload_url"]);
    expect(Buffer.from(String(input.image_base64), "base64")).toEqual(PNG);
    expect(input.prompt).toBe("the waves roll in");
    expect(input.seed).toBe(video.seed);
    expect(videoEndpoint.requests[0].authorization).toBe("Bearer test-video-runpod-key");
    expect(imageEndpoint.requests.filter((r) => r.path === "/run"), "nothing more goes to the Image Endpoint").toHaveLength(0);

    videoEndpoint.script({ statuses: [status("IN_PROGRESS")] });
    await step();
    expect((await view()).status).toBe("in_progress");

    expect((await playTheWorker()).ok).toBe(true);
    videoEndpoint.script({ statuses: [videoCompleted(video.seed)] });
    await step();

    expect(await view()).toMatchObject({
      status: "completed",
      width: 928,
      height: 928,
      frames: 121,
      fps: 24,
      sizeBytes: MP4.length,
      error: null,
    });
    const file = await browser.get(`/api/videos/${video.id}/file`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("video/mp4");
    expect(file.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(MP4);
  });
});

async function finishedVideo(prompt = "the waves roll in") {
  const made = await userWithVideo(prompt);
  await made.playTheWorker();
  videoEndpoint.script({ statuses: [videoCompleted(made.video.seed)] });
  await made.step();
  expect((await made.view()).status).toBe("completed");
  return made;
}

describe("the Video file route", () => {
  it("answers a Range request with 206 and just those bytes, so browsers can seek", async () => {
    const { browser, video } = await finishedVideo();

    const response = await browser.request("GET", `/api/videos/${video.id}/file`, undefined, { Range: "bytes=100-199" });

    expect(response.status).toBe(206);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-range")).toBe(`bytes 100-199/${MP4.length}`);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(MP4.subarray(100, 200));
  });

  it("sends the Video as an attachment named after the prompt and seed with ?download=1", async () => {
    const { browser, video } = await finishedVideo("The waves, rolling in!");

    const response = await browser.get(`/api/videos/${video.id}/file?download=1`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="the-waves-rolling-in_seed${video.seed}.mp4"`,
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(MP4);
  });

  it("tells no shared cache to keep the Video", async () => {
    const { browser, video } = await finishedVideo();

    const response = await browser.get(`/api/videos/${video.id}/file`);

    const cacheControl = response.headers.get("cache-control") ?? "";
    expect(cacheControl).toMatch(/private/);
    expect(cacheControl).not.toMatch(/public|s-maxage/);
  });

  it("answers 401 to visitors who aren't signed in and 404 to every other User", async () => {
    const { video } = await finishedVideo("my private waves");
    const other = new Browser();
    await other.signIn(await createUser());

    expect((await new Browser().get(`/api/videos/${video.id}/file`)).status).toBe(401);
    expect((await new Browser().get(`/api/videos/${video.id}`)).status).toBe(401);
    expect((await other.get(`/api/videos/${video.id}/file`)).status).toBe(404);
    expect((await other.get(`/api/videos/${video.id}/file?download=1`)).status).toBe(404);
    const view = await other.get(`/api/videos/${video.id}`);
    expect(view.status).toBe(404);
    expect(await view.text()).not.toContain("my private waves");
  });

  it("answers 404 while the Video is unfinished", async () => {
    const { browser, video } = await userWithVideo();

    expect((await browser.get(`/api/videos/${video.id}/file`)).status).toBe(404);
  });
});

describe("how a Video ends", () => {
  it("fails with an upload error when Runpod says COMPLETED but no MP4 arrived in Storage", async () => {
    const { browser, video, step, view } = await userWithVideo();
    videoEndpoint.script({ statuses: [videoCompleted(video.seed)] });

    await step();

    const failed = await view();
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/upload/i);
    expect((await browser.get(`/api/videos/${video.id}/file`)).status).toBe(404);
  });

  it("fails with the Worker's message when the Worker returns an error", async () => {
    const { step, view } = await userWithVideo();
    videoEndpoint.script({ statuses: [status("COMPLETED", { output: { error: "Storage refused the upload (413)." } })] });

    await step();

    expect(await view()).toMatchObject({ status: "failed", error: "Storage refused the upload (413)." });
  });

  it("fails when the Job fails on Runpod, and is cancelled when Runpod cancels it", async () => {
    const failing = await userWithVideo();
    videoEndpoint.script({ statuses: [status("FAILED", { error: "CUDA out of memory" })] });
    await failing.step();
    expect(await failing.view()).toMatchObject({ status: "failed", error: "CUDA out of memory" });

    const cancelled = await userWithVideo();
    videoEndpoint.script({ statuses: [status("CANCELLED")] });
    await cancelled.step();
    expect((await cancelled.view()).status).toBe("cancelled");
  });

  it("two follower runs over the same finished Video leave it completed once", async () => {
    const { video, playTheWorker, step, view } = await userWithVideo();
    await playTheWorker();
    videoEndpoint.script({ statuses: [videoCompleted(video.seed)] });

    await Promise.all([step(), step()]);
    const first = await view();
    await step();

    expect(first.status).toBe("completed");
    expect((await view()).finishedAt).toBe(first.finishedAt);
  });
});

describe("starting a Video", () => {
  it("answers 404 for an Image that isn't the User's own finished Image, and nothing reaches Runpod", async () => {
    const { user, browser } = await signedIn();
    const mine = await completedImage(user, browser);
    imageEndpoint.script({});
    const unfinished = await (await browser.post("/api/jobs", { prompt: "not done yet" })).json();
    const other = await signedIn();
    videoEndpoint.script({});

    for (const sourceImageId of [unfinished.id, "00000000-0000-4000-8000-000000000000", "not-an-id", undefined]) {
      const response = await browser.post("/api/videos", { sourceImageId, prompt: "move" });
      expect(response.status, String(sourceImageId)).toBe(404);
    }
    expect((await other.browser.post("/api/videos", { sourceImageId: mine.id, prompt: "move" })).status).toBe(404);
    expect(videoEndpoint.requests).toEqual([]);
  });

  it("refuses an empty or whitespace-only prompt with 400 naming the prompt", async () => {
    const { user, browser } = await signedIn();
    const image = await completedImage(user, browser);
    videoEndpoint.script({});

    for (const prompt of ["", "   ", undefined, 7]) {
      const response = await browser.post("/api/videos", { sourceImageId: image.id, prompt });
      expect(response.status, String(prompt)).toBe(400);
      expect((await response.json()).fields.prompt).toBeTruthy();
    }
    expect(videoEndpoint.requests).toEqual([]);
  });

  it("answers 409 while the User already has an unfinished Video, and allows a new one once it has finished", async () => {
    const { browser, image, video, playTheWorker, step } = await userWithVideo();

    const second = await browser.post("/api/videos", { sourceImageId: image.id, prompt: "again" });
    expect(second.status).toBe(409);
    expect((await second.json()).error).toBeTruthy();
    expect(videoEndpoint.requests.filter((r) => r.path === "/run")).toHaveLength(1);

    await playTheWorker();
    videoEndpoint.script({ statuses: [videoCompleted(video.seed)] });
    await step();
    videoEndpoint.script({});
    expect((await browser.post("/api/videos", { sourceImageId: image.id, prompt: "again" })).status).toBe(201);
  });

  it("lets only one of two creates at once succeed", async () => {
    const { user, browser } = await signedIn();
    const image = await completedImage(user, browser);
    videoEndpoint.script({});

    const responses = await Promise.all(
      Array.from({ length: 3 }, () => browser.clone().post("/api/videos", { sourceImageId: image.id, prompt: "at once" })),
    );

    expect(responses.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(videoEndpoint.requests.filter((r) => r.path === "/run")).toHaveLength(1);
  });

  it("doesn't block making Images, and an Image doesn't block a Video", async () => {
    const { browser } = await userWithVideo();
    imageEndpoint.script({});

    expect((await browser.post("/api/jobs", { prompt: "an Image meanwhile" })).status).toBe(201);
  });

  it("marks the Video failed when Runpod refuses it, and the User can start another", async () => {
    const { user, browser } = await signedIn();
    const image = await completedImage(user, browser);
    videoEndpoint.script({ run: { status: 400, body: { error: "bad input" } } });

    const refused = await browser.post("/api/videos", { sourceImageId: image.id, prompt: "refused" });

    expect(refused.status).toBe(502);
    const { id } = await refused.json();
    expect(await (await browser.get(`/api/videos/${id}`)).json()).toMatchObject({ status: "failed" });
    videoEndpoint.script({});
    expect((await browser.post("/api/videos", { sourceImageId: image.id, prompt: "again" })).status).toBe(201);
  });

  it("keeps the Video when its Source Image is deleted, without the link", async () => {
    const { browser, image, video } = await finishedVideo();

    expect((await browser.request("DELETE", `/api/images/${image.id}`)).status).toBe(204);

    const kept = await (await browser.get(`/api/videos/${video.id}`)).json();
    expect(kept).toMatchObject({ status: "completed", sourceImageId: null });
    expect((await browser.get(`/api/videos/${video.id}/file`)).status).toBe(200);
  });
});

describe("the User's current Video", () => {
  it("shows the unfinished Video while it runs and the completed one once it finishes, surviving a reload", async () => {
    const { browser } = await signedIn();
    expect(await (await browser.get("/api/videos/current")).json()).toMatchObject({ unfinished: null, completed: null, ended: null });

    const { browser: own, video, playTheWorker, step } = await userWithVideo();
    expect(await (await own.get("/api/videos/current")).json()).toMatchObject({
      unfinished: { id: video.id, status: "pending" },
      completed: null,
    });

    await playTheWorker();
    videoEndpoint.script({ statuses: [videoCompleted(video.seed)] });
    await step();

    expect(await (await own.get("/api/videos/current")).json()).toMatchObject({
      unfinished: null,
      completed: { id: video.id, status: "completed" },
    });
    expect((await new Browser().get("/api/videos/current")).status).toBe(401);
  });

  it("doesn't show a failure older than the User's completed Video, and forgets it", async () => {
    const { browser, image, video: failed, step } = await userWithVideo();
    videoEndpoint.script({ statuses: [status("FAILED", { error: "CUDA out of memory" })] });
    await step();
    const next = await anotherVideo(browser, image.id);
    await next.playTheWorker();
    videoEndpoint.script({ statuses: [videoCompleted(next.video.seed)] });
    await step();

    expect(await (await browser.get("/api/videos/current")).json()).toMatchObject({
      unfinished: null,
      completed: { id: next.video.id },
      ended: null,
    });
    expect((await browser.get(`/api/videos/${failed.id}`)).status, "the older failure is forgotten unseen").toBe(404);
  });

  it("shows only the newest of several unseen failures, once, and forgets the older ones", async () => {
    const { browser, image, video: first, step } = await userWithVideo();
    videoEndpoint.script({ statuses: [status("FAILED", { error: "first" })] });
    await step();
    const second = await anotherVideo(browser, image.id);
    videoEndpoint.script({ statuses: [status("FAILED", { error: "second" })] });
    await step();

    expect((await (await browser.get("/api/videos/current")).json()).ended).toMatchObject({ id: second.video.id, error: "second" });
    expect((await (await browser.get("/api/videos/current")).json()).ended).toBeNull();
    expect((await browser.get(`/api/videos/${first.id}`)).status).toBe(404);
  });
});

async function anotherVideo(browser: Browser, sourceImageId: string, prompt = "the tide goes out") {
  videoEndpoint.script({});
  const response = await browser.post("/api/videos", { sourceImageId, prompt });
  expect(response.status).toBe(201);
  const video: VideoView = await response.json();
  const uploadUrl = String(lastVideoInput().upload_url);
  return { video, playTheWorker: () => upload(uploadUrl) };
}

async function filesOf(user: TestUser) {
  const { data, error } = await (await supabaseAs(user)).storage.from("videos").list(user.id);
  expect(error).toBeNull();
  return (data ?? []).map((file) => file.name).sort();
}

async function playable(browser: Browser, videoId: string) {
  const [file, download] = await Promise.all([
    browser.get(`/api/videos/${videoId}/file`),
    browser.get(`/api/videos/${videoId}/file?download=1`),
  ]);
  return file.status === 200 && download.status === 200 && Buffer.from(await file.arrayBuffer()).equals(MP4);
}

describe("replacing the User's Video (ADR 0010)", () => {
  it("keeps the old Video playable while a new one runs, and deletes it, file and row, once the new one completes", async () => {
    const { user, browser, image, video: old, step } = await finishedVideo();
    const next = await anotherVideo(browser, image.id);

    videoEndpoint.script({ statuses: [status("IN_PROGRESS")] });
    await step();
    expect(await playable(browser, old.id)).toBe(true);
    expect(await (await browser.get("/api/videos/current")).json()).toMatchObject({
      unfinished: { id: next.video.id },
      completed: { id: old.id },
    });

    await next.playTheWorker();
    videoEndpoint.script({ statuses: [videoCompleted(next.video.seed)] });
    await step();

    expect(await (await browser.get("/api/videos/current")).json()).toMatchObject({
      unfinished: null,
      completed: { id: next.video.id, status: "completed" },
    });
    expect(await playable(browser, next.video.id)).toBe(true);
    expect((await browser.get(`/api/videos/${old.id}`)).status).toBe(404);
    expect((await browser.get(`/api/videos/${old.id}/file`)).status).toBe(404);
    expect(await filesOf(user)).toEqual([`${next.video.id}.mp4`]);
  });

  it("two follower runs at once over the replacing Video leave the User one Video and one file", async () => {
    const { user, browser, image, video: old, step } = await finishedVideo();
    const next = await anotherVideo(browser, image.id);
    await next.playTheWorker();
    videoEndpoint.script({ statuses: [videoCompleted(next.video.seed)] });

    await Promise.all([step(), step()]);
    await step();

    expect((await browser.get(`/api/videos/${old.id}`)).status).toBe(404);
    expect(await (await browser.get(`/api/videos/${next.video.id}`)).json()).toMatchObject({ status: "completed" });
    expect(await filesOf(user)).toEqual([`${next.video.id}.mp4`]);
  });

  it("leaves the old Video untouched when the new one fails, tells the User why once, then forgets the failed one", async () => {
    const { user, browser, image, video: old, step } = await finishedVideo();
    const next = await anotherVideo(browser, image.id);
    videoEndpoint.script({ statuses: [status("FAILED", { error: "CUDA out of memory" })] });
    await step();
    await step();

    const shown = await (await browser.get("/api/videos/current")).json();
    expect(shown).toMatchObject({
      unfinished: null,
      completed: { id: old.id, status: "completed" },
      ended: { id: next.video.id, status: "failed", error: "CUDA out of memory" },
    });
    expect(await (await browser.get("/api/videos/current")).json()).toMatchObject({
      unfinished: null,
      completed: { id: old.id },
      ended: null,
    });
    expect((await browser.get(`/api/videos/${next.video.id}`)).status).toBe(404);
    expect(await playable(browser, old.id)).toBe(true);
    expect(await filesOf(user)).toEqual([`${old.id}.mp4`]);
  });

  it("shows a final outcome once to the panel's polling too", async () => {
    const { browser, video, step, view } = await userWithVideo();
    videoEndpoint.script({ statuses: [status("FAILED", { error: "CUDA out of memory" })] });
    await step();

    expect(await view()).toMatchObject({ status: "failed", error: "CUDA out of memory" });
    expect((await browser.get(`/api/videos/${video.id}`)).status).toBe(404);
    expect(await (await browser.get("/api/videos/current")).json()).toMatchObject({ unfinished: null, completed: null, ended: null });
  });

  it("leaves no file behind when a failed Video's Worker had uploaded one", async () => {
    const { user, browser, video, playTheWorker, step } = await userWithVideo();
    await playTheWorker();
    videoEndpoint.script({ statuses: [videoCompleted(video.seed, { size_bytes: MP4.length + 1 })] });
    await step();

    expect((await (await browser.get("/api/videos/current")).json()).ended).toMatchObject({ status: "failed" });
    expect(await filesOf(user)).toEqual([]);
  });

  it("removes the file a failed Video's Worker uploads after the User was shown the failure", async () => {
    const { user, browser, playTheWorker, step } = await userWithVideo();
    videoEndpoint.script({ statuses: [status("FAILED", { error: "the Worker lost touch" })] });
    await step();
    expect((await (await browser.get("/api/videos/current")).json()).ended).toMatchObject({ status: "failed" });

    expect((await playTheWorker()).ok, "the upload URL still works after the Video is forgotten").toBe(true);
    expect(await filesOf(user)).toHaveLength(1);
    await step();

    expect(await filesOf(user), "a User holds no Video file that no Video owns").toEqual([]);
  });
});

describe("cancelling a Video", () => {
  it("cancels the unfinished Video on Runpod, shows it cancelled once, and leaves the old Video untouched", async () => {
    const { user, browser, image, video: old, step } = await finishedVideo();
    const next = await anotherVideo(browser, image.id);

    const response = await browser.post(`/api/videos/${next.video.id}/cancel`, {});

    expect(response.status).toBe(202);
    const cancel = videoEndpoint.requests.find((r) => r.path.startsWith("/cancel/"));
    expect(cancel).toMatchObject({ method: "POST", authorization: "Bearer test-video-runpod-key" });
    videoEndpoint.script({ statuses: [status("CANCELLED")] });
    await step();
    expect(await (await browser.get("/api/videos/current")).json()).toMatchObject({
      unfinished: null,
      completed: { id: old.id, status: "completed" },
      ended: { id: next.video.id, status: "cancelled" },
    });
    expect(await (await browser.get("/api/videos/current")).json()).toMatchObject({
      unfinished: null,
      completed: { id: old.id },
      ended: null,
    });
    expect((await browser.get(`/api/videos/${next.video.id}`)).status).toBe(404);
    expect(await playable(browser, old.id)).toBe(true);
    expect(await filesOf(user)).toEqual([`${old.id}.mp4`]);
  });

  it("lets a new Video start once the unfinished one is cancelled", async () => {
    const { browser, image, video, step } = await userWithVideo();

    expect((await browser.post(`/api/videos/${video.id}/cancel`, {})).status).toBe(202);
    videoEndpoint.script({ statuses: [status("CANCELLED")] });
    await step();

    videoEndpoint.script({});
    expect((await browser.post("/api/videos", { sourceImageId: image.id, prompt: "again" })).status).toBe(201);
  });

  it("answers 409 for a finished Video and 404 to other Users and for unknown ids, and nothing reaches Runpod", async () => {
    const { browser, video } = await finishedVideo();
    const unfinished = await userWithVideo();
    const other = await signedIn();
    videoEndpoint.script({});

    expect((await browser.post(`/api/videos/${video.id}/cancel`, {})).status).toBe(409);
    expect((await other.browser.post(`/api/videos/${unfinished.video.id}/cancel`, {})).status).toBe(404);
    expect((await browser.post("/api/videos/not-an-id/cancel", {})).status).toBe(404);
    expect((await new Browser().post(`/api/videos/${unfinished.video.id}/cancel`, {})).status).toBe(401);
    expect(videoEndpoint.requests).toEqual([]);
    expect((await unfinished.view()).status).toBe("pending");
  });

  it("answers 502 and keeps the Video running when Runpod doesn't take the cancel", async () => {
    const { browser, video, view } = await userWithVideo();
    videoEndpoint.script({ cancel: { status: 500, body: { error: "down" } } });

    const response = await browser.post(`/api/videos/${video.id}/cancel`, {});

    expect(response.status).toBe(502);
    expect((await view()).status).toBe("pending");
  });
});

async function videoStuckBeforeRunpod() {
  const { user, browser } = await signedIn();
  const image = await completedImage(user, browser);
  videoEndpoint.script({ run: { status: 200, body: { status: "IN_QUEUE" }, delayMs: 2000 } });
  const creating = browser.post("/api/videos", { sourceImageId: image.id, prompt: "a Video on its way" });
  await expect.poll(() => videoEndpoint.requests.length, { timeout: 10_000 }).toBe(1);
  const { unfinished: stuck } = await (await browser.get("/api/videos/current")).json();
  expect(stuck.status).toBe("pending");
  const view = async (): Promise<VideoView> => (await browser.get(`/api/videos/${stuck.id}`)).json();
  return { user, browser, creating, stuck, view };
}

describe("a Video the server stopped before sending (ADR 0003)", () => {
  it("is marked failed by the follower once it has had 2 minutes to reach Runpod", async () => {
    const { user, creating, view } = await videoStuckBeforeRunpod();

    await processPendingJobs({ userId: user.id });
    expect((await view()).status).toBe("pending");
    await processPendingJobs({ userId: user.id, now: Date.now() + 3 * 60_000 });

    const video = await view();
    expect(video.status).toBe("failed");
    expect(video.error).toMatch(/never reached Runpod/i);
    await creating;
  });

  it("is cancelled on Runpod when its Runpod id arrives after the follower gave up on it", async () => {
    const { user, creating, view } = await videoStuckBeforeRunpod();
    await processPendingJobs({ userId: user.id, now: Date.now() + 3 * 60_000 });

    const response = await creating;

    expect(response.status).toBe(500);
    const [run, cancel] = videoEndpoint.requests;
    expect(run.path).toBe("/run");
    expect(cancel).toMatchObject({ method: "POST", authorization: "Bearer test-video-runpod-key" });
    expect(cancel.path).toMatch(/^\/cancel\/job-/);
    expect((await view()).status).toBe("failed");
  });
});

describe("what a User's own session can do", () => {
  it("can't store a Video row, change one, or put a file in the videos bucket", async () => {
    const { user, video } = await finishedVideo();
    const own = await supabaseAs(user);

    const inserted = await own.from("videos").insert({ user_id: user.id, status: "completed", prompt: "x", seed: 1, file_path: "x" });
    expect(inserted.error).not.toBeNull();
    const updated = await own.from("videos").update({ status: "pending" }).eq("id", video.id).select();
    expect(updated.error !== null || updated.data?.length === 0).toBe(true);
    const uploaded = await own.storage.from("videos").upload(`${user.id}/mine.mp4`, MP4, { contentType: "video/mp4" });
    expect(uploaded.error).not.toBeNull();
    const read = await own.storage.from("videos").download(`${user.id}/${video.id}.mp4`);
    expect(read.error).toBeNull();
  });

  it("can't read another User's Video row or file", async () => {
    const { user, video } = await finishedVideo();
    const other = await supabaseAs(await createUser());

    expect((await other.from("videos").select().eq("id", video.id)).data).toEqual([]);
    expect((await other.storage.from("videos").download(`${user.id}/${video.id}.mp4`)).error).not.toBeNull();
  });

  it("can't start a Video from another User's Image through create_pending_video", async () => {
    const owner = await signedIn();
    const image = await completedImage(owner.user, owner.browser);
    const other = await supabaseAs(await createUser());

    const { data } = await other.rpc("create_pending_video", {
      id: "00000000-0000-4000-8000-000000000001",
      source_image_id: image.id,
      prompt: "stolen",
      seed: 1,
      user_limit: 3,
      site_limit: 30,
    });
    expect(data).toEqual({ allowed: false, reason: "source_image" });
  });
});

describe("the videos bucket", () => {
  it("takes only MP4s through the upload URL", async () => {
    const { playTheWorker } = await userWithVideo();

    const refused = await playTheWorker(PNG, "image/png");

    expect(refused.ok).toBe(false);
  });
});
