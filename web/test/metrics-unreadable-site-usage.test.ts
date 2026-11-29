import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeGrafana } from "./fake-grafana";
import { LOCAL_SITE_LIMIT } from "./global-setup";

const SITE_LIMIT = "site.limit";
const SITE_JOBS_COUNTED = "site.jobs.counted";
const JOBS_FINISHED = "jobs.finished";

let grafana: FakeGrafana;

beforeAll(async () => {
  grafana = await FakeGrafana.start();
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = grafana.endpoint;
  process.env.SUPABASE_URL = grafana.url;
});

afterAll(async () => {
  await grafana.close();
});

describe("when the Jobs counted against the Site limit can't be read", () => {
  it("a push leaves that value out and still carries everything else", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { recordJobFinished } = await import("@/lib/metrics");
    const userId = randomUUID();

    recordJobFinished(userId, "completed");

    await expect.poll(() => grafana.pushes.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(5);
    const lines = logged.mock.calls.map((call) => String(call[0]));
    logged.mockRestore();
    expect(grafana.counter(JOBS_FINISHED, { "user.id": userId, outcome: "completed" })).toBe(1);
    expect(grafana.gauge(SITE_LIMIT)).toBe(LOCAL_SITE_LIMIT);
    expect(grafana.gauge(SITE_JOBS_COUNTED), "the database address answers 404 to the count").toBeUndefined();
    for (const push of grafana.pushes) expect(push.metrics).toEqual(expect.arrayContaining([JOBS_FINISHED, SITE_LIMIT]));
    expect(lines.filter((line) => /^Metrics: /.test(line)), lines.join("\n")).toHaveLength(1);
    expect(lines[0]).toContain(SITE_JOBS_COUNTED);
  });
});
