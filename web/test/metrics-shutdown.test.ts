import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { recordJobFinished, stopMetrics } from "@/lib/metrics";
import { FakeGrafana } from "./fake-grafana";
import { JOBS_FINISHED } from "./metrics-helpers";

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
    const finished = () => grafana.counter(JOBS_FINISHED, { "user.id": userId });
    recordJobFinished("image", userId, "completed");

    await stopMetrics();

    expect(finished(), "pushed by the time the stop returns, without waiting for the interval").toBe(1);
    const thisCopy = grafana.pushes.find((push) => push.text.includes(userId))?.instanceId;
    const pushesFromThisCopy = () => grafana.pushes.filter((push) => push.instanceId === thisCopy).length;
    const pushesAtStop = pushesFromThisCopy();
    expect(() => recordJobFinished("image", userId, "completed")).not.toThrow();
    await stopMetrics();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(pushesFromThisCopy(), "no push after the stop; the test server is another copy and goes on pushing").toBe(pushesAtStop);
    expect(finished()).toBe(1);
  });
});
