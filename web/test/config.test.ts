import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";

const ENV = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service",
  RUNPOD_API_KEY: "key",
  RUNPOD_ENDPOINT_ID: "ep1",
};

describe("configuration", () => {
  it("names each missing or blank variable", () => {
    for (const name of Object.keys(ENV)) {
      expect(() => loadConfig({ ...ENV, [name]: undefined })).toThrow(name);
      expect(() => loadConfig({ ...ENV, [name]: "  " })).toThrow(name);
    }
  });

  it("sends Jobs to the Endpoint on Runpod unless RUNPOD_API_BASE overrides it", () => {
    expect(loadConfig(ENV).runpodApiBase).toBe("https://api.runpod.ai/v2/ep1");
    expect(loadConfig({ ...ENV, RUNPOD_API_BASE: "http://127.0.0.1:9999/" }).runpodApiBase).toBe("http://127.0.0.1:9999");
  });

  it("runs the Job follower timer unless JOB_FOLLOWER is off", () => {
    expect(loadConfig(ENV).jobFollowerTimer).toBe(true);
    expect(loadConfig({ ...ENV, JOB_FOLLOWER: "off" }).jobFollowerTimer).toBe(false);
  });

  it("limits each User to 20 Jobs and the site to 200 Jobs in 24 hours unless USER_LIMIT or SITE_LIMIT overrides it", () => {
    expect(loadConfig(ENV).jobLimits).toEqual({ userLimit: 20, siteLimit: 200 });
    expect(loadConfig({ ...ENV, USER_LIMIT: " 5 ", SITE_LIMIT: "1000" }).jobLimits).toEqual({ userLimit: 5, siteLimit: 1000 });
  });

  it("refuses a limit that isn't a positive whole number", () => {
    for (const name of ["USER_LIMIT", "SITE_LIMIT"]) {
      for (const bad of ["0", "-3", "2.5", "ten", "1e3", "20 Jobs"]) {
        expect(() => loadConfig({ ...ENV, [name]: bad }), `${name}=${bad}`).toThrow(name);
      }
    }
  });
});
