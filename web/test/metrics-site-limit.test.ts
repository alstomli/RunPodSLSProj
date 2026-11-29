import { beforeAll, describe, expect, it } from "vitest";
import { startMetrics } from "@/lib/metrics";
import { Browser, createUser } from "./app";
import { LOCAL_SITE_LIMIT } from "./global-setup";
import { fakesForThisFile, SITE_JOBS_COUNTED, SITE_LIMIT } from "./metrics-helpers";

const fakes = fakesForThisFile();

beforeAll(() => {
  startMetrics();
});

describe("Site limit usage, as Grafana Cloud receives it", () => {
  it("reports the configured Site limit", async () => {
    await expect.poll(() => fakes.grafana.gauge(SITE_LIMIT)).toBe(LOCAL_SITE_LIMIT);
  });

  it("creating a Job raises the Jobs counted against the Site limit", async () => {
    await expect.poll(() => fakes.grafana.gauge(SITE_JOBS_COUNTED)).toBeGreaterThanOrEqual(0);
    const before = fakes.grafana.gauge(SITE_JOBS_COUNTED) ?? NaN;
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);
    fakes.runpod.script({});

    const response = await browser.post("/api/jobs", { prompt: "one more Job for the site" });

    expect(response.status).toBe(201);
    await expect
      .poll(() => fakes.grafana.gauge(SITE_JOBS_COUNTED), { message: "the local stack is shared, so other runs may raise it further" })
      .toBeGreaterThanOrEqual(before + 1);
  });

  it("carries no label on either value", async () => {
    await expect.poll(() => fakes.grafana.labelNames(SITE_JOBS_COUNTED)).toEqual([]);
    expect(fakes.grafana.labelNames(SITE_LIMIT)).toEqual([]);
  });
});
