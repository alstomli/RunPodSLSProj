import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";
import { runpodClient } from "@/lib/runpod";
import { FakeRunpod } from "./fake-runpod";

const SUPABASE = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service",
};

const V1 = { RUNPOD_API_KEY: "v1-key", RUNPOD_ENDPOINT_ID: "v1-endpoint" };

const V2 = { RUNPOD_API_KEY_V2: "v2-key", RUNPOD_ENDPOINT_ID_V2: "v2-endpoint" };

const ENV = { ...SUPABASE, ...V1, ...V2 };

describe("USE_V2_ENDPOINT", () => {
  let v1Endpoint: FakeRunpod;
  let v2Endpoint: FakeRunpod;

  beforeEach(async () => {
    v1Endpoint = await FakeRunpod.start();
    v2Endpoint = await FakeRunpod.start();
  });
  afterEach(async () => {
    await v1Endpoint.close();
    await v2Endpoint.close();
  });

  async function sendJob(useV2: string | undefined) {
    v1Endpoint.script({});
    v2Endpoint.script({});
    const env = { ...ENV, RUNPOD_API_BASE: v1Endpoint.url, RUNPOD_API_BASE_V2: v2Endpoint.url, USE_V2_ENDPOINT: useV2 };
    const runpod = runpodClient(loadConfig(env).runpodEndpoints.image, []);
    const jobId = await runpod.submit({ prompt: "a cat", width: 1024, height: 1024, steps: 28, guidance: 3.5, seed: 7 });
    await runpod.status(jobId);
    await runpod.cancel(jobId);
  }

  const calls = (endpoint: FakeRunpod) => endpoint.requests.map((r) => [r.method, r.path.split("/")[1], r.authorization]);

  it("submits, follows and cancels Jobs on the v2 Endpoint with the v2 key when true", async () => {
    await sendJob("true");

    expect(v1Endpoint.requests).toEqual([]);
    expect(calls(v2Endpoint)).toEqual([
      ["POST", "run", "Bearer v2-key"],
      ["GET", "status", "Bearer v2-key"],
      ["POST", "cancel", "Bearer v2-key"],
    ]);
  });

  it("submits, follows and cancels Jobs on the v1 Endpoint with the v1 key when false or unset", async () => {
    for (const useV2 of ["false", "", undefined]) {
      await sendJob(useV2);

      expect(v2Endpoint.requests, String(useV2)).toEqual([]);
      expect(calls(v1Endpoint), String(useV2)).toEqual([
        ["POST", "run", "Bearer v1-key"],
        ["GET", "status", "Bearer v1-key"],
        ["POST", "cancel", "Bearer v1-key"],
      ]);
    }
  });

  it("needs only the chosen Endpoint's key and id, naming the missing ones", () => {
    expect(loadConfig({ ...SUPABASE, ...V1 }).runpodEndpoints.image.id).toBe("v1-endpoint");
    expect(loadConfig({ ...SUPABASE, ...V2, USE_V2_ENDPOINT: "true" }).runpodEndpoints.image.id).toBe("v2-endpoint");
    for (const name of Object.keys(V2)) {
      for (const blank of [undefined, " "]) {
        expect(() => loadConfig({ ...ENV, USE_V2_ENDPOINT: "true", [name]: blank })).toThrow(`Missing environment variable(s): ${name}`);
      }
    }
  });

  it("refuses a value other than true or false", () => {
    expect(loadConfig({ ...ENV, USE_V2_ENDPOINT: " true " }).runpodEndpoints.image.apiKey).toBe("v2-key");
    for (const bad of ["TRUE", "yes", "1", "on", "v2"]) {
      expect(() => loadConfig({ ...ENV, USE_V2_ENDPOINT: bad }), bad).toThrow(`USE_V2_ENDPOINT must be true or false, not "${bad}"`);
    }
  });

  it("goes to Runpod's URL for the v2 Endpoint unless RUNPOD_API_BASE_V2 overrides it", () => {
    expect(loadConfig({ ...ENV, USE_V2_ENDPOINT: "true" }).runpodEndpoints.image.apiBase).toBe("https://api.runpod.ai/v2/v2-endpoint");
    expect(loadConfig({ ...ENV, USE_V2_ENDPOINT: "true", RUNPOD_API_BASE_V2: "http://127.0.0.1:9999/" }).runpodEndpoints.image.apiBase).toBe(
      "http://127.0.0.1:9999",
    );
  });
});
