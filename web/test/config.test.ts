import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import { GRAFANA_CLOUD_VARIABLES, loadConfig } from "@/lib/config";
import { runpodClient } from "@/lib/runpod";
import { FakeRunpod } from "./fake-runpod";
import { GRAFANA_CLOUD_VARIABLES as SCRIPTS_GRAFANA_CLOUD_VARIABLES } from "../scripts/grafana-cloud-variables.mjs";

const ENV = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service",
  RUNPOD_API_KEY: "key",
  RUNPOD_ENDPOINT_ID: "ep1",
};

const GRAFANA = {
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp-gateway-prod-us-east-0.grafana.net/otlp",
  OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic%20dGVzdDp0b2tlbg==",
};

describe("configuration", () => {
  it("names each missing or blank variable", () => {
    for (const name of Object.keys(ENV)) {
      expect(() => loadConfig({ ...ENV, [name]: undefined })).toThrow(name);
      expect(() => loadConfig({ ...ENV, [name]: "  " })).toThrow(name);
    }
  });

  it("runs the Job follower timer unless JOB_FOLLOWER is off", () => {
    expect(loadConfig(ENV).jobFollowerTimer).toBe(true);
    expect(loadConfig({ ...ENV, JOB_FOLLOWER: "off" }).jobFollowerTimer).toBe(false);
  });

  it("limits each User to 20 Jobs and the site to 200 Jobs in 24 hours unless USER_LIMIT or SITE_LIMIT overrides it", () => {
    expect(loadConfig(ENV).jobLimits).toEqual({ userLimit: 20, siteLimit: 200 });
    expect(loadConfig({ ...ENV, USER_LIMIT: " 5 ", SITE_LIMIT: "1000" }).jobLimits).toEqual({ userLimit: 5, siteLimit: 1000 });
  });

  it("limits each User to 3 Videos and the site to 30 Videos in 24 hours unless USER_VIDEO_LIMIT or SITE_VIDEO_LIMIT overrides it", () => {
    expect(loadConfig(ENV).videoLimits).toEqual({ userLimit: 3, siteLimit: 30 });
    expect(loadConfig({ ...ENV, USER_VIDEO_LIMIT: " 5 ", SITE_VIDEO_LIMIT: "100" }).videoLimits).toEqual({ userLimit: 5, siteLimit: 100 });
    expect(loadConfig({ ...ENV, USER_LIMIT: "7" }).videoLimits, "the Image limits are apart").toEqual({ userLimit: 3, siteLimit: 30 });
  });

  it("leaves SIGTERM and SIGINT to the app only when NEXT_MANUAL_SIG_HANDLE is set, as Next decides", () => {
    expect(loadConfig(ENV).stopSignalsLeftToTheApp).toBe(false);
    expect(loadConfig({ ...ENV, NEXT_MANUAL_SIG_HANDLE: "" }).stopSignalsLeftToTheApp).toBe(false);
    expect(loadConfig({ ...ENV, NEXT_MANUAL_SIG_HANDLE: "true" }).stopSignalsLeftToTheApp).toBe(true);
  });

  it("names the Grafana Cloud variables the same in the app, the scripts and the tests", () => {
    expect([...GRAFANA_CLOUD_VARIABLES], "the list dev-local and the smoke test remove").toEqual(SCRIPTS_GRAFANA_CLOUD_VARIABLES);
    expect(Object.keys(GRAFANA), "this file's Grafana Cloud variables").toEqual([...GRAFANA_CLOUD_VARIABLES]);
    expect(loadConfig(inject("env")).metrics, "the test server's variables switch metrics on").not.toBeNull();
  });

  it("keeps metrics off when neither Grafana Cloud variable is set", () => {
    expect(loadConfig(ENV).metrics).toBeNull();
    expect(loadConfig({ ...ENV, OTEL_EXPORTER_OTLP_ENDPOINT: " ", OTEL_EXPORTER_OTLP_HEADERS: "" }).metrics).toBeNull();
  });

  it("pushes metrics once a minute when both Grafana Cloud variables are set, unless METRICS_PUSH_INTERVAL_MS overrides it", () => {
    const on = { ...ENV, ...GRAFANA };
    expect(loadConfig(on).metrics).toEqual({ pushIntervalMs: 60_000 });
    expect(loadConfig({ ...on, METRICS_PUSH_INTERVAL_MS: " 250 " }).metrics).toEqual({ pushIntervalMs: 250 });
  });

  it("refuses to start with only one Grafana Cloud variable, naming the missing one", () => {
    for (const [set, missing] of [
      ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"],
      ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_ENDPOINT"],
    ] as const) {
      expect(() => loadConfig({ ...ENV, [set]: GRAFANA[set] }), `only ${set}`).toThrow(
        `Missing environment variable(s): ${missing}`,
      );
    }
  });

  it("refuses a Grafana Cloud endpoint that isn't an http or https URL", () => {
    for (const bad of ["otlp-gateway.grafana.net/otlp", "ftp://example.test/otlp", "not a url"]) {
      expect(() => loadConfig({ ...ENV, ...GRAFANA, OTEL_EXPORTER_OTLP_ENDPOINT: bad }), bad).toThrow("OTEL_EXPORTER_OTLP_ENDPOINT");
    }
  });

  it("refuses a push interval that isn't a positive whole number, with metrics on or off", () => {
    for (const bad of ["0", "-3", "2.5", "a minute", "1e3"]) {
      expect(() => loadConfig({ ...ENV, METRICS_PUSH_INTERVAL_MS: bad }), `off, ${bad}`).toThrow("METRICS_PUSH_INTERVAL_MS");
      expect(() => loadConfig({ ...ENV, ...GRAFANA, METRICS_PUSH_INTERVAL_MS: bad }), `on, ${bad}`).toThrow("METRICS_PUSH_INTERVAL_MS");
    }
  });

  it("refuses a limit that isn't a positive whole number", () => {
    for (const name of ["USER_LIMIT", "SITE_LIMIT", "USER_VIDEO_LIMIT", "SITE_VIDEO_LIMIT"]) {
      for (const bad of ["0", "-3", "2.5", "ten", "1e3", "20 Jobs"]) {
        expect(() => loadConfig({ ...ENV, [name]: bad }), `${name}=${bad}`).toThrow(name);
      }
    }
  });
});

const CHOICE_SUPABASE = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service",
};

const V1 = { RUNPOD_API_KEY: "v1-key", RUNPOD_ENDPOINT_ID: "v1-endpoint" };

const V2 = { RUNPOD_API_KEY_V2: "v2-key", RUNPOD_ENDPOINT_ID_V2: "v2-endpoint" };

const CHOICE_ENV = { ...CHOICE_SUPABASE, ...V1, ...V2 };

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
    const env = { ...CHOICE_ENV, RUNPOD_API_BASE: v1Endpoint.url, RUNPOD_API_BASE_V2: v2Endpoint.url, USE_V2_ENDPOINT: useV2 };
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
    expect(loadConfig({ ...CHOICE_SUPABASE, ...V1 }).runpodEndpoints.image.id).toBe("v1-endpoint");
    expect(loadConfig({ ...CHOICE_SUPABASE, ...V2, USE_V2_ENDPOINT: "true" }).runpodEndpoints.image.id).toBe("v2-endpoint");
    for (const name of Object.keys(V2)) {
      for (const blank of [undefined, " "]) {
        expect(() => loadConfig({ ...CHOICE_ENV, USE_V2_ENDPOINT: "true", [name]: blank })).toThrow(`Missing environment variable(s): ${name}`);
      }
    }
  });

  it("refuses a value other than true or false", () => {
    expect(loadConfig({ ...CHOICE_ENV, USE_V2_ENDPOINT: " true " }).runpodEndpoints.image.apiKey).toBe("v2-key");
    for (const bad of ["TRUE", "yes", "1", "on", "v2"]) {
      expect(() => loadConfig({ ...CHOICE_ENV, USE_V2_ENDPOINT: bad }), bad).toThrow(`USE_V2_ENDPOINT must be true or false, not "${bad}"`);
    }
  });

  it("goes to Runpod's URL for the v2 Endpoint unless RUNPOD_API_BASE_V2 overrides it", () => {
    expect(loadConfig({ ...CHOICE_ENV, USE_V2_ENDPOINT: "true" }).runpodEndpoints.image.apiBase).toBe("https://api.runpod.ai/v2/v2-endpoint");
    expect(loadConfig({ ...CHOICE_ENV, USE_V2_ENDPOINT: "true", RUNPOD_API_BASE_V2: "http://127.0.0.1:9999/" }).runpodEndpoints.image.apiBase).toBe(
      "http://127.0.0.1:9999",
    );
  });
});

const ENDPOINTS_ENV = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service",
  RUNPOD_API_KEY: "image-key",
  RUNPOD_ENDPOINT_ID: "image-endpoint",
};

const VIDEO = { RUNPOD_VIDEO_ENDPOINT_ID: "video-endpoint", RUNPOD_VIDEO_API_KEY: "video-key" };

describe("the named Endpoints in the configuration", () => {
  it("names the Endpoint Image Jobs go to the Image Endpoint", () => {
    expect(loadConfig(ENDPOINTS_ENV).runpodEndpoints.image).toEqual({
      name: "image",
      id: "image-endpoint",
      apiKey: "image-key",
      apiBase: "https://api.runpod.ai/v2/image-endpoint",
    });
  });

  it("has no Video Endpoint, and no error, while RUNPOD_VIDEO_ENDPOINT_ID is unset or blank", () => {
    expect(loadConfig(ENDPOINTS_ENV).runpodEndpoints.video).toBeNull();
    expect(loadConfig({ ...ENDPOINTS_ENV, RUNPOD_VIDEO_ENDPOINT_ID: "  " }).runpodEndpoints.video).toBeNull();
    expect(loadConfig({ ...ENDPOINTS_ENV, RUNPOD_VIDEO_API_KEY: "video-key" }).runpodEndpoints.video).toBeNull();
  });

  it("reads the Video Endpoint's id and API key, going to Runpod's URL for it unless RUNPOD_VIDEO_API_BASE overrides it", () => {
    expect(loadConfig({ ...ENDPOINTS_ENV, ...VIDEO }).runpodEndpoints.video).toEqual({
      name: "video",
      id: "video-endpoint",
      apiKey: "video-key",
      apiBase: "https://api.runpod.ai/v2/video-endpoint",
    });
    expect(loadConfig({ ...ENDPOINTS_ENV, ...VIDEO, RUNPOD_VIDEO_API_BASE: " http://127.0.0.1:9999/ " }).runpodEndpoints.video?.apiBase).toBe(
      "http://127.0.0.1:9999",
    );
  });

  it("refuses a Video Endpoint id without its API key, naming the missing one", () => {
    for (const blank of [undefined, " "]) {
      expect(() => loadConfig({ ...ENDPOINTS_ENV, ...VIDEO, RUNPOD_VIDEO_API_KEY: blank })).toThrow(
        "Missing environment variable(s): RUNPOD_VIDEO_API_KEY",
      );
    }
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
    return loadConfig({ ...ENDPOINTS_ENV, ...VIDEO, RUNPOD_API_BASE: imageEndpoint.url, RUNPOD_VIDEO_API_BASE: videoEndpoint.url }).runpodEndpoints;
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
});
