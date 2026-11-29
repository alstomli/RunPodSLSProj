import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { METRICS, startMetrics } from "@/lib/metrics";
import { FakeGrafana } from "./fake-grafana";

let grafana: FakeGrafana;

beforeAll(async () => {
  grafana = await FakeGrafana.start({ port: inject("grafanaPort") });
});

afterAll(async () => {
  await grafana.close();
});

const COUNTERS_WITHOUT_LABELS = Object.values(METRICS).filter(
  (metric) => metric.kind === "counter" && !metric.namesUser && Object.keys(metric.labels).length === 0,
);

describe("a copy of the app that has just started", () => {
  it("pushes each counter without labels at zero, so its first count shows as an increase", async () => {
    expect(COUNTERS_WITHOUT_LABELS.map((metric) => metric.name)).toContain(METRICS.followerRunsFailed.name);
    await expect.poll(() => grafana.instanceIds.length, { message: "the test server pushes on its own" }).toBeGreaterThan(0);
    const before = new Set(grafana.instanceIds);

    startMetrics();

    await expect.poll(() => grafana.instanceIds.filter((id) => !before.has(id))).toHaveLength(1);
    const thisCopy = grafana.instanceIds.find((id) => !before.has(id));
    for (const { name } of COUNTERS_WITHOUT_LABELS) {
      expect(grafana.counterOf(thisCopy, name), `${name} as this copy pushes it before any count`).toBe(0);
    }
  });
});
