import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";
import { runpodClient } from "@/lib/runpod";
import { FakeRunpod } from "./fake-runpod";

const ENV = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service",
  RUNPOD_API_KEY: "image-key",
  RUNPOD_ENDPOINT_ID: "image-endpoint",
};

const VIDEO = { RUNPOD_VIDEO_ENDPOINT_ID: "video-endpoint", RUNPOD_VIDEO_API_KEY: "video-key" };

describe("the named Endpoints in the configuration", () => {
  it("names the Endpoint Image Jobs go to the Image Endpoint, with the v1/v2 choice as before", () => {
    expect(loadConfig(ENV).runpodEndpoints.image).toEqual({
      name: "image",
      id: "image-endpoint",
      apiKey: "image-key",
      apiBase: "https://api.runpod.ai/v2/image-endpoint",
    });
    const v2 = { ...ENV, USE_V2_ENDPOINT: "true", RUNPOD_API_KEY_V2: "v2-key", RUNPOD_ENDPOINT_ID_V2: "v2-endpoint" };
    expect(loadConfig(v2).runpodEndpoints.image).toEqual({
      name: "image",
      id: "v2-endpoint",
      apiKey: "v2-key",
      apiBase: "https://api.runpod.ai/v2/v2-endpoint",
    });
  });

  it("has no Video Endpoint, and no error, while RUNPOD_VIDEO_ENDPOINT_ID is unset or blank", () => {
    expect(loadConfig(ENV).runpodEndpoints.video).toBeNull();
    expect(loadConfig({ ...ENV, RUNPOD_VIDEO_ENDPOINT_ID: "  " }).runpodEndpoints.video).toBeNull();
    expect(loadConfig({ ...ENV, RUNPOD_VIDEO_API_KEY: "video-key" }).runpodEndpoints.video).toBeNull();
  });

  it("reads the Video Endpoint's id and API key, going to Runpod's URL for it unless RUNPOD_VIDEO_API_BASE overrides it", () => {
    expect(loadConfig({ ...ENV, ...VIDEO }).runpodEndpoints.video).toEqual({
      name: "video",
      id: "video-endpoint",
      apiKey: "video-key",
      apiBase: "https://api.runpod.ai/v2/video-endpoint",
    });
    expect(loadConfig({ ...ENV, ...VIDEO, RUNPOD_VIDEO_API_BASE: " http://127.0.0.1:9999/ " }).runpodEndpoints.video?.apiBase).toBe(
      "http://127.0.0.1:9999",
    );
  });

  it("refuses a Video Endpoint id without its API key, naming the missing one", () => {
    for (const blank of [undefined, " "]) {
      expect(() => loadConfig({ ...ENV, ...VIDEO, RUNPOD_VIDEO_API_KEY: blank })).toThrow(
        "Missing environment variable(s): RUNPOD_VIDEO_API_KEY",
      );
    }
  });

  it("leaves the Image Endpoint as it is when a Video Endpoint is set", () => {
    expect(loadConfig({ ...ENV, ...VIDEO }).runpodEndpoints.image).toEqual(loadConfig(ENV).runpodEndpoints.image);
  });
});

describe("a Runpod client for each Endpoint", () => {
  let imageEndpoint: FakeRunpod;
  let videoEndpoint: FakeRunpod;

  beforeEach(async () => {
    imageEndpoint = await FakeRunpod.start();
    videoEndpoint = await FakeRunpod.start();
  });
  afterEach(async () => {
    await imageEndpoint.close();
    await videoEndpoint.close();
  });

  function endpoints() {
    return loadConfig({ ...ENV, ...VIDEO, RUNPOD_API_BASE: imageEndpoint.url, RUNPOD_VIDEO_API_BASE: videoEndpoint.url }).runpodEndpoints;
  }

  const calls = (endpoint: FakeRunpod) => endpoint.requests.map((r) => [r.method, r.path.split("/")[1], r.authorization]);

  it("submits, follows and cancels on the Video Endpoint with its own key, leaving the Image Endpoint alone", async () => {
    videoEndpoint.script({});
    const runpod = runpodClient(endpoints().video!, []);

    const jobId = await runpod.submit({ prompt: "a cat", width: 1024, height: 1024, steps: 28, guidance: 3.5, seed: 7 });
    await runpod.status(jobId);
    await runpod.cancel(jobId);

    expect(imageEndpoint.requests).toEqual([]);
    expect(calls(videoEndpoint)).toEqual([
      ["POST", "run", "Bearer video-key"],
      ["GET", "status", "Bearer video-key"],
      ["POST", "cancel", "Bearer video-key"],
    ]);
  });

  it("retries /run on the Video Endpoint only on 429, as on the Image Endpoint", async () => {
    for (const name of ["image", "video"] as const) {
      const fake = name === "image" ? imageEndpoint : videoEndpoint;
      const runpod = runpodClient(endpoints()[name]!, [0, 0, 0]);
      const submit = () => runpod.submit({ prompt: "a cat", width: 1024, height: 1024, steps: 28, guidance: 3.5, seed: 7 });

      fake.script({ run: [{ status: 429 }, { status: 200, body: { id: "after-429" } }] });
      expect(await submit(), name).toBe("after-429");
      expect(fake.requests, `${name}: a 429 is tried again`).toHaveLength(2);

      fake.script({ run: [{ status: 503 }, { status: 200, body: { id: "never" } }] });
      await expect(submit(), name).rejects.toThrow("503");
      expect(fake.requests, `${name}: a 503 is not tried again`).toHaveLength(1);
    }
  });
});
