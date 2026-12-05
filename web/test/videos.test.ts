import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { Browser, createUser, type TestUser } from "./app";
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
type VideoView = {
  id: string;
  status: string;
  prompt: string;
  sourceImageId: string | null;
  seed: number;
  width: number | null;
  height: number | null;
  frames: number | null;
  fps: number | null;
  sizeBytes: number | null;
  error: string | null;
  elapsedSeconds: number;
};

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
  return (run!.body as { input: Record<string, unknown> }).input;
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
