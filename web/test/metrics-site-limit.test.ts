import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { startMetrics } from "@/lib/metrics";
import { Browser, createUser } from "./app";
import { FakeGrafana } from "./fake-grafana";
import { FakeRunpod } from "./fake-runpod";
import { LOCAL_SITE_LIMIT } from "./global-setup";

const SITE_LIMIT = "site.limit";
const SITE_JOBS_COUNTED = "site.jobs.counted";

let runpod: FakeRunpod;
let grafana: FakeGrafana;

beforeAll(async () => {
  runpod = await FakeRunpod.start(inject("runpodPort"));
  grafana = await FakeGrafana.start({ port: inject("grafanaPort") });
  startMetrics();
});

afterAll(async () => {
  await runpod.close();
  await grafana.close();
});

describe("Site limit usage, as Grafana Cloud receives it", () => {
  it("reports the configured Site limit", async () => {
    await expect.poll(() => grafana.gauge(SITE_LIMIT)).toBe(LOCAL_SITE_LIMIT);
  });

  it("creating a Job raises the Jobs counted against the Site limit", async () => {
    await expect.poll(() => grafana.gauge(SITE_JOBS_COUNTED)).toBeGreaterThanOrEqual(0);
    const before = grafana.gauge(SITE_JOBS_COUNTED) ?? NaN;
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);
    runpod.script({});

    const response = await browser.post("/api/jobs", { prompt: "one more Job for the site" });

    expect(response.status).toBe(201);
    await expect
      .poll(() => grafana.gauge(SITE_JOBS_COUNTED), { message: "the local stack is shared, so other runs may raise it further" })
      .toBeGreaterThanOrEqual(before + 1);
  });

  it("carries no label on either value", async () => {
    await expect.poll(() => grafana.labelNames(SITE_JOBS_COUNTED)).toEqual([]);
    expect(grafana.labelNames(SITE_LIMIT)).toEqual([]);
  });
});
