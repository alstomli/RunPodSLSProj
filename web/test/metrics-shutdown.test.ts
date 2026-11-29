import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { recordJobFinished, stopMetrics } from "@/lib/metrics";
import { FakeGrafana } from "./fake-grafana";

let grafana: FakeGrafana;

beforeAll(async () => {
  grafana = await FakeGrafana.start({ port: inject("grafanaPort") });
});

afterAll(async () => {
  await grafana.close();
});

describe("a clean shutdown", () => {
  it("makes one last push before it finishes, and nothing is recorded after it", async () => {
    const userId = randomUUID();
    const finished = () => grafana.counter("jobs.finished", { "user.id": userId });
    recordJobFinished(userId, "completed");

    await stopMetrics();

    expect(finished(), "pushed by the time the stop returns, without waiting for the interval").toBe(1);
    const pushesFromThisProcess = () => grafana.pushes.filter((push) => push.metrics.includes("jobs.finished")).length;
    const pushesAtStop = pushesFromThisProcess();
    expect(() => recordJobFinished(userId, "completed")).not.toThrow();
    await stopMetrics();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(pushesFromThisProcess(), "no push after the stop; the test server goes on pushing its gauges").toBe(pushesAtStop);
    expect(finished()).toBe(1);
  });
});
