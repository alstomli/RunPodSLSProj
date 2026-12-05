import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { field, trustedJson } from "@/lib/utils/unknown";
import type { VideoView } from "@/lib/video-view";
import { Browser, createUser, serviceSupabase, supabaseAs, type TestUser } from "./app";
import { FakeRunpod, status } from "./fake-runpod";

const MP4 = fs.readFileSync(path.join(__dirname, "..", "scripts", "demo-video.mp4"));
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("a Source Image to delete")]);
const DAY = 24 * 60 * 60_000;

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

async function signedIn() {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  return { user, browser };
}

async function completedImage(user: TestUser, browser: Browser): Promise<{ id: string }> {
  imageEndpoint.script({});
  const created = await browser.post("/api/jobs", { prompt: "a lighthouse at dusk" });
  expect(created.status).toBe(201);
  const image: { id: string; seed: number } = await created.json();
  imageEndpoint.script({
    statuses: [status("COMPLETED", { output: { image_base64: PNG.toString("base64"), seed: image.seed } })],
  });
  await processPendingJobs({ userId: user.id });
  expect((await (await browser.get(`/api/jobs/${image.id}`)).json()).status).toBe("completed");
  return image;
}

function lastUploadUrl() {
  const run = videoEndpoint.requests.filter((r) => r.path === "/run").at(-1);
  return String(trustedJson<Record<string, unknown>>(field(run?.body, "input")).upload_url);
}

// Starts a Video from a new completed Image of the User's.
async function startVideo(user: TestUser, browser: Browser) {
  const image = await completedImage(user, browser);
  videoEndpoint.script({});
  const response = await browser.post("/api/videos", { sourceImageId: image.id, prompt: "the waves roll in" });
  expect(response.status).toBe(201);
  const video: VideoView = await response.json();
  return { image, video, uploadUrl: lastUploadUrl() };
}

// Plays the Video Worker: uploads the MP4 and has Runpod report COMPLETED.
async function finishVideo(user: TestUser, video: VideoView, uploadUrl: string) {
  const put = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": "video/mp4" }, body: new Uint8Array(MP4) });
  expect(put.ok).toBe(true);
  videoEndpoint.script({
    statuses: [
      status("COMPLETED", {
        output: { width: 928, height: 928, frames: 121, fps: 24, seed: video.seed, prompt: "x", size_bytes: MP4.length },
      }),
    ],
  });
  await processPendingJobs({ userId: user.id });
}

async function finishedVideo() {
  const { user, browser } = await signedIn();
  const { image, video, uploadUrl } = await startVideo(user, browser);
  await finishVideo(user, video, uploadUrl);
  expect((await (await browser.get(`/api/videos/${video.id}`)).json()).status).toBe("completed");
  return { user, browser, image, video };
}

async function current(browser: Browser) {
  return (await browser.get("/api/videos/current")).json();
}

describe("deleting a Video", () => {
  it("removes the User's finished Video and its file for good", async () => {
    const { user, browser, video } = await finishedVideo();

    const response = await browser.request("DELETE", `/api/videos/${video.id}`);

    expect(response.status).toBe(204);
    expect((await browser.get(`/api/videos/${video.id}`)).status).toBe(404);
    expect((await browser.get(`/api/videos/${video.id}/file`)).status).toBe(404);
    expect(await current(browser)).toMatchObject({ unfinished: null, completed: null });
    expect((await serviceSupabase().storage.from("videos").list(user.id)).data ?? []).toEqual([]);
  });

  it("finishes a delete whose file went but whose row stayed, when the User tries again", async () => {
    const { user, browser, video } = await finishedVideo();
    const removed = await serviceSupabase().storage.from("videos").remove([`${user.id}/${video.id}.mp4`]);
    if (removed.error) throw removed.error;

    const response = await browser.request("DELETE", `/api/videos/${video.id}`);

    expect(response.status, "a file that is already gone doesn't block the delete").toBe(204);
    expect((await browser.get(`/api/videos/${video.id}`)).status).toBe(404);
  });

  it("removes a failed or a cancelled Video too", async () => {
    for (const final of ["FAILED", "CANCELLED"]) {
      const { user, browser } = await signedIn();
      const { video } = await startVideo(user, browser);
      videoEndpoint.script({ statuses: [status(final, { error: "it ended" })] });
      await processPendingJobs({ userId: user.id });
      // Not fetched first: a fetch that shows a failed or cancelled Video already forgets it (ADR 0010).

      expect((await browser.request("DELETE", `/api/videos/${video.id}`)).status, final).toBe(204);
      expect((await browser.get(`/api/videos/${video.id}`)).status, final).toBe(404);
    }
  });

  it("is a 404 for an unfinished Video (pending, in queue, in progress), which stays as it was", async () => {
    for (const reached of [null, "IN_QUEUE", "IN_PROGRESS"]) {
      const { user, browser } = await signedIn();
      const { video } = await startVideo(user, browser);
      if (reached) {
        videoEndpoint.script({ statuses: [status(reached)] });
        await processPendingJobs({ userId: user.id });
      }
      const before: VideoView = await (await browser.get(`/api/videos/${video.id}`)).json();
      expect(before.status).toBe(reached?.toLowerCase() ?? "pending");

      const response = await browser.request("DELETE", `/api/videos/${video.id}`);

      expect(response.status, before.status).toBe(404);
      expect(await (await browser.get(`/api/videos/${video.id}`)).json()).toMatchObject({ id: video.id, status: before.status });
    }
  });

  it("is a 404 for another User's Video, which stays theirs", async () => {
    const owner = await finishedVideo();
    const other = await signedIn();

    const response = await other.browser.request("DELETE", `/api/videos/${owner.video.id}`);

    expect(response.status).toBe(404);
    expect((await owner.browser.get(`/api/videos/${owner.video.id}`)).status).toBe(200);
    expect((await owner.browser.get(`/api/videos/${owner.video.id}/file`)).status).toBe(200);
  });

  it("is a 401 for visitors who aren't signed in", async () => {
    const { browser, video } = await finishedVideo();

    expect((await new Browser().request("DELETE", `/api/videos/${video.id}`)).status).toBe(401);
    expect((await browser.get(`/api/videos/${video.id}/file`)).status).toBe(200);
  });

  it("is a 404 for an unknown id, one that isn't an id at all, and the second time", async () => {
    const { browser, video } = await finishedVideo();

    for (const id of [randomUUID(), "not-an-id"]) {
      expect((await browser.request("DELETE", `/api/videos/${id}`)).status, id).toBe(404);
    }
    expect((await browser.request("DELETE", `/api/videos/${video.id}`)).status).toBe(204);
    expect((await browser.request("DELETE", `/api/videos/${video.id}`)).status).toBe(404);
  });

  it("still counts against the User Video limit", async () => {
    const { user, browser } = await signedIn();
    for (let made = 0; made < 3; made++) {
      const { video, uploadUrl } = await startVideo(user, browser);
      await finishVideo(user, video, uploadUrl);
      expect((await browser.request("DELETE", `/api/videos/${video.id}`)).status).toBe(204);
    }
    const image = await completedImage(user, browser);
    videoEndpoint.script({});

    const response = await browser.post("/api/videos", { sourceImageId: image.id, prompt: "one too many" });

    expect(response.status).toBe(429);
  });
});

describe("a User's own Supabase session", () => {
  it("can't delete another User's Video row or file", async () => {
    const owner = await finishedVideo();
    const other = await supabaseAs(await createUser());

    const row = await other.from("videos").delete().eq("id", owner.video.id).select();
    const file = await other.storage.from("videos").remove([`${owner.user.id}/${owner.video.id}.mp4`]);

    expect(row.data ?? []).toEqual([]);
    expect(file.data ?? []).toEqual([]);
    expect((await owner.browser.get(`/api/videos/${owner.video.id}/file`)).status).toBe(200);
  });

  it("can't delete the file of its own unfinished Video", async () => {
    const { user, browser } = await signedIn();
    const { video, uploadUrl } = await startVideo(user, browser);
    const put = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": "video/mp4" }, body: new Uint8Array(MP4) });
    expect(put.ok).toBe(true);
    const own = await supabaseAs(user);

    const file = await own.storage.from("videos").remove([`${user.id}/${video.id}.mp4`]);
    const row = await own.from("videos").delete().eq("id", video.id).select();

    expect(file.data ?? []).toEqual([]);
    expect(row.data ?? []).toEqual([]);
  });
});

// Deleting the Source Image by hand is in videos.test.ts.
describe("the Source Image expiring", () => {
  it("keeps the Video when the Image expires, and clears its link", async () => {
    const { user, browser, image, video } = await finishedVideo();
    await moveCreatedAt("videos", video.id, 2 * DAY);

    await processPendingJobs({ userId: user.id, now: Date.now() + 8 * DAY });

    expect((await browser.get(`/api/jobs/${image.id}`)).status, "the Image expired").toBe(404);
    expect(await (await browser.get(`/api/videos/${video.id}`)).json()).toMatchObject({ status: "completed", sourceImageId: null });
    expect((await browser.get(`/api/videos/${video.id}/file`)).status).toBe(200);
  });
});

async function moveCreatedAt(table: "videos" | "images", id: string, by: number) {
  const service = serviceSupabase();
  const { data, error } = await service.from(table).select("created_at").eq("id", id).single();
  if (error) throw error;
  const moved = new Date(Date.parse(data.created_at) + by).toISOString();
  const update = await service.from(table).update({ created_at: moved }).eq("id", id);
  if (update.error) throw update.error;
}

describe("the 7-day clean-up", () => {
  it("deletes a User's finished Video and its file 7 days on, and keeps other Users' younger ones", async () => {
    const { user, browser, video } = await finishedVideo();
    const other = await finishedVideo();
    await moveCreatedAt("videos", other.video.id, 2 * DAY);

    await processPendingJobs({ userId: user.id, now: Date.now() + 8 * DAY });
    await processPendingJobs({ userId: other.user.id, now: Date.now() + 8 * DAY });

    expect((await browser.get(`/api/videos/${video.id}`)).status).toBe(404);
    expect((await browser.get(`/api/videos/${video.id}/file`)).status).toBe(404);
    const stored = await serviceSupabase().storage.from("videos").list(user.id);
    expect(stored.data ?? []).toEqual([]);
    expect((await other.browser.get(`/api/videos/${other.video.id}/file`)).status).toBe(200);
  });

  it("deletes failed Videos 7 days on, and never an unfinished one", async () => {
    const { user, browser } = await signedIn();
    const { video: failed } = await startVideo(user, browser);
    videoEndpoint.script({ statuses: [status("FAILED", { error: "it ended" })] });
    await processPendingJobs({ userId: user.id });
    const { video: running } = await startVideo(user, browser);
    videoEndpoint.script({ statuses: [status("IN_QUEUE")] });

    await processPendingJobs({ userId: user.id, now: Date.now() + 8 * DAY });

    expect((await browser.get(`/api/videos/${failed.id}`)).status).toBe(404);
    expect(await (await browser.get(`/api/videos/${running.id}`)).json()).toMatchObject({ status: "in_queue" });
  });

  it("removes a row whose file has already gone", async () => {
    const { user, browser, video } = await finishedVideo();
    const removed = await serviceSupabase().storage.from("videos").remove([`${user.id}/${video.id}.mp4`]);
    if (removed.error) throw removed.error;

    await processPendingJobs({ userId: user.id, now: Date.now() + 8 * DAY });

    expect((await browser.get(`/api/videos/${video.id}`)).status).toBe(404);
  });
});
