import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeGrafana, TEST_GRAFANA } from "./fake-grafana";

type Attributes = Record<string, string>;

function attributes(values: Attributes) {
  return Object.entries(values).map(([key, stringValue]) => ({ key, value: { stringValue } }));
}

function nanos(ms: number) {
  return `${ms}000000`;
}

function push(instanceId: string, metrics: unknown[]) {
  return {
    resourceMetrics: [
      {
        resource: { attributes: attributes({ "service.name": "web", "service.instance.id": instanceId }) },
        scopeMetrics: [{ scope: { name: "web" }, metrics }],
      },
    ],
  };
}

function sum(name: string, points: { labels?: Attributes; at: number; value: number }[]) {
  return {
    name,
    sum: {
      aggregationTemporality: 2,
      isMonotonic: true,
      dataPoints: points.map(({ labels = {}, at, value }) => ({
        attributes: attributes(labels),
        timeUnixNano: nanos(at),
        asDouble: value,
      })),
    },
  };
}

function gauge(name: string, at: number, value: number) {
  return { name, gauge: { dataPoints: [{ attributes: [], timeUnixNano: nanos(at), asInt: String(value) }] } };
}

function histogram(name: string, at: number, bucketCounts: number[], total: number) {
  return {
    name,
    histogram: {
      aggregationTemporality: 2,
      dataPoints: [
        {
          attributes: [],
          timeUnixNano: nanos(at),
          explicitBounds: [1, 5],
          bucketCounts: bucketCounts.map(String),
          count: String(bucketCounts.reduce((a, b) => a + b, 0)),
          sum: total,
        },
      ],
    },
  };
}

describe("fake Grafana Cloud", () => {
  let grafana: FakeGrafana;

  beforeEach(async () => {
    grafana = await FakeGrafana.start();
  });
  afterEach(() => grafana.close());

  const send = (body: unknown, headers: Record<string, string> = { Authorization: TEST_GRAFANA.authorization }) =>
    fetch(`${grafana.endpoint}/v1/metrics`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  it("accepts an OTLP push and records who sent it", async () => {
    const response = await send(push("copy-a", [sum("jobs.finished", [{ at: 1000, value: 1 }])]));

    expect(response.status).toBe(200);
    expect(grafana.pushes).toHaveLength(1);
    expect(grafana.pushes[0]).toMatchObject({
      path: "/otlp/v1/metrics",
      authorization: TEST_GRAFANA.authorization,
      serviceName: "web",
      instanceId: "copy-a",
      metrics: ["jobs.finished"],
    });
    expect(grafana.instanceIds).toEqual(["copy-a"]);
  });

  it("refuses a push without the credentials and keeps none of its values", async () => {
    const body = push("copy-a", [sum("jobs.finished", [{ at: 1000, value: 1 }])]);

    expect((await send(body, {})).status).toBe(401);
    expect((await send(body, { Authorization: "Basic wrong" })).status).toBe(401);

    expect(grafana.pushes).toEqual([]);
    expect(grafana.refused).toHaveLength(2);
    expect(grafana.counter("jobs.finished")).toBeUndefined();
  });

  it("answers 404 anywhere but the metrics path", async () => {
    const response = await fetch(`${grafana.endpoint}/v1/traces`, {
      method: "POST",
      headers: { Authorization: TEST_GRAFANA.authorization },
      body: "{}",
    });

    expect(response.status).toBe(404);
  });

  it("reads a counter as the newest running total, even when an older push arrives later", async () => {
    await send(push("copy-a", [sum("jobs.finished", [{ labels: { outcome: "completed" }, at: 2000, value: 3 }])]));
    await send(push("copy-a", [sum("jobs.finished", [{ labels: { outcome: "completed" }, at: 1000, value: 1 }])]));

    expect(grafana.counter("jobs.finished", { outcome: "completed" })).toBe(3);
    expect(grafana.reportedAt("jobs.finished", { outcome: "completed" })).toBe(2000);
  });

  it("adds a counter across copies of the app and across the series the labels match", async () => {
    await send(
      push("copy-a", [
        sum("jobs.finished", [
          { labels: { "user.id": "u1", outcome: "completed" }, at: 1000, value: 2 },
          { labels: { "user.id": "u1", outcome: "failed" }, at: 1000, value: 1 },
          { labels: { "user.id": "u2", outcome: "completed" }, at: 1000, value: 10 },
        ]),
      ]),
    );
    await send(push("copy-b", [sum("jobs.finished", [{ labels: { "user.id": "u1", outcome: "completed" }, at: 3000, value: 4 }])]));

    expect(grafana.counter("jobs.finished", { "user.id": "u1", outcome: "completed" })).toBe(6);
    expect(grafana.counter("jobs.finished", { "user.id": "u1" })).toBe(7);
    expect(grafana.counter("jobs.finished", { "user.id": "nobody" })).toBeUndefined();
    expect(grafana.counter("jobs.refused")).toBeUndefined();
    expect(grafana.reportedAt("jobs.finished", { "user.id": "u1", outcome: "completed" }), "the copy that reported longest ago").toBe(1000);
  });

  it("lists the values a label takes on the series the other labels match, leaving out series without it", async () => {
    await send(
      push("copy-a", [
        sum("jobs.finished", [
          { labels: { "user.id": "u1", outcome: "failed", reason: "timed_out" }, at: 1000, value: 1 },
          { labels: { "user.id": "u1", outcome: "completed" }, at: 1000, value: 2 },
          { labels: { "user.id": "u2", outcome: "failed", reason: "worker_error" }, at: 1000, value: 1 },
        ]),
      ]),
    );
    await send(
      push("copy-b", [sum("jobs.finished", [{ labels: { "user.id": "u1", outcome: "failed", reason: "result_expired" }, at: 1000, value: 1 }])]),
    );

    expect(grafana.labelValues("jobs.finished", "reason", { "user.id": "u1" })).toEqual(["result_expired", "timed_out"]);
    expect(grafana.labelValues("jobs.finished", "reason", { "user.id": "u1", outcome: "completed" })).toEqual([]);
    expect(grafana.labelValues("jobs.finished", "reason")).toEqual(["result_expired", "timed_out", "worker_error"]);
  });

  it("reads a gauge as the highest of the copies' newest values", async () => {
    await send(push("copy-a", [gauge("site.limit", 1000, 200)]));
    await send(push("copy-a", [gauge("site.limit", 2000, 150)]));
    await send(push("copy-b", [gauge("site.limit", 1500, 100)]));

    expect(grafana.gauge("site.limit")).toBe(150);
    expect(grafana.counter("site.limit"), "a gauge is not a counter").toBeUndefined();
  });

  it("names the labels a metric was pushed with", async () => {
    await send(
      push("copy-a", [
        sum("jobs.finished", [{ labels: { "user.id": "u1", outcome: "completed" }, at: 1000, value: 2 }]),
        gauge("site.limit", 1000, 200),
      ]),
    );

    expect(grafana.labelNames("jobs.finished")).toEqual(["outcome", "user.id"]);
    expect(grafana.labelNames("site.limit")).toEqual([]);
    expect(grafana.labelNames("jobs.refused"), "a metric never pushed").toBeUndefined();
  });

  it("reads a histogram with running bucket counts, added across copies", async () => {
    await send(push("copy-a", [histogram("job.wait", 1000, [1, 2, 0], 7.5)]));
    await send(push("copy-b", [histogram("job.wait", 1000, [0, 0, 1], 60)]));

    expect(grafana.histogram("job.wait")).toEqual({
      count: 4,
      sum: 67.5,
      buckets: [
        { upTo: 1, count: 1 },
        { upTo: 5, count: 3 },
        { upTo: Infinity, count: 4 },
      ],
    });
    expect(grafana.histogram("job.run")).toBeUndefined();
  });

  it("can be told to answer with an error, keeping nothing", async () => {
    grafana.answerWith(503);

    const response = await send(push("copy-a", [sum("jobs.finished", [{ at: 1000, value: 1 }])]));

    expect(response.status).toBe(503);
    expect(grafana.pushes).toEqual([]);
  });
});
