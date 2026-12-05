import { describe, expect, inject, it } from "vitest";
import { GRAFANA_CLOUD_VARIABLES, loadConfig } from "@/lib/config";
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

  it("sends Jobs to the Endpoint on Runpod unless RUNPOD_API_BASE overrides it", () => {
    expect(loadConfig(ENV).runpodEndpoints.image.apiBase).toBe("https://api.runpod.ai/v2/ep1");
    expect(loadConfig({ ...ENV, RUNPOD_API_BASE: "http://127.0.0.1:9999/" }).runpodEndpoints.image.apiBase).toBe("http://127.0.0.1:9999");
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
