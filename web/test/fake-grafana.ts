import http from "node:http";
import { field } from "../lib/utils/unknown";

export const TEST_GRAFANA = { authorization: "Basic dGVzdC1pbnN0YW5jZTp0ZXN0LXRva2Vu", pushPath: "/otlp/v1/metrics" };

export type Labels = Record<string, string>;

export type Histogram = { count: number; sum: number; buckets: { upTo: number; count: number }[] };

export type RecordedPush = {
  path: string;
  authorization: string | undefined;
  contentType: string | undefined;
  text: string;
  serviceName: string | undefined;
  instanceId: string | undefined;
  metrics: string[];
};

type Kind = "sum" | "gauge" | "histogram";

type Point = {
  instanceId: string;
  metric: string;
  kind: Kind;
  labels: Labels;
  time: bigint;
  value: number;
  histogram?: Histogram;
};

type StartOptions = { port?: number; host?: string; authorization?: string };

const NANOSECONDS_PER_MILLISECOND = BigInt(1_000_000);

const KINDS =["sum", "gauge", "histogram"] as const;

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function labelsFrom(attributes: unknown): Labels {
  const labels: Labels = {};
  for (const attribute of list(attributes)) {
    const key = text(field(attribute, "key"));
    const value = field(attribute, "value");
    const scalar =
      field(value, "stringValue") ?? field(value, "intValue") ?? field(value, "doubleValue") ?? field(value, "boolValue");
    if (key !== undefined && scalar !== undefined) labels[key] = String(scalar);
  }
  return labels;
}

function histogramFrom(point: unknown): Histogram {
  const bounds = list(field(point, "explicitBounds")).map(Number);
  const counts = list(field(point, "bucketCounts")).map(Number);
  let running = 0;
  const buckets = counts.map((count, index) => {
    running += count;
    return { upTo: index < bounds.length ? bounds[index] : Infinity, count: running };
  });
  return { count: Number(field(point, "count")), sum: Number(field(point, "sum")), buckets };
}

function pointsFrom(resourceMetrics: unknown): { labels: Labels; points: Omit<Point, "instanceId">[] } {
  const points: Omit<Point, "instanceId">[] = [];
  for (const scope of list(field(resourceMetrics, "scopeMetrics"))) {
    for (const metric of list(field(scope, "metrics"))) {
      const name = text(field(metric, "name"));
      const kind = KINDS.find((candidate) => field(metric, candidate) !== undefined);
      if (name === undefined || kind === undefined) continue;
      for (const point of list(field(field(metric, kind), "dataPoints"))) {
        points.push({
          metric: name,
          kind,
          labels: labelsFrom(field(point, "attributes")),
          time: BigInt(text(field(point, "timeUnixNano")) ?? "0"),
          value: Number(field(point, "asDouble") ?? field(point, "asInt") ?? NaN),
          histogram: kind === "histogram" ? histogramFrom(point) : undefined,
        });
      }
    }
  }
  return { labels: labelsFrom(field(field(resourceMetrics, "resource"), "attributes")), points };
}

function seriesKey(point: Pick<Point, "instanceId" | "metric" | "labels">) {
  return JSON.stringify([point.instanceId, point.metric, Object.entries(point.labels).sort()]);
}

export class FakeGrafana {
  readonly pushes: RecordedPush[] = [];
  readonly refused: RecordedPush[] = [];
  private readonly latest = new Map<string, Point>();
  private answer = 200;

  private constructor(
    private readonly server: http.Server,
    readonly url: string,
    private readonly authorization: string,
  ) {}

  static async start({ port = 0, host = "127.0.0.1", authorization = TEST_GRAFANA.authorization }: StartOptions = {}) {
    const holder: { fake?: FakeGrafana } = {};
    const server = http.createServer((req, res) => holder.fake!.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("The fake Grafana Cloud isn't listening on a TCP port");
    holder.fake = new FakeGrafana(server, `http://127.0.0.1:${address.port}`, authorization);
    return holder.fake;
  }

  get endpoint() {
    return `${this.url}/otlp`;
  }

  get instanceIds() {
    return [...new Set(this.pushes.map((push) => push.instanceId))];
  }

  answerWith(status: number) {
    this.answer = status;
  }

  counter(metric: string, labels: Labels = {}): number | undefined {
    const points = this.series(metric, "sum", labels);
    return points.length ? points.reduce((total, point) => total + point.value, 0) : undefined;
  }

  counterOf(instanceId: string | undefined, metric: string): number | undefined {
    return this.series(metric, "sum", {}).find((point) => point.instanceId === instanceId)?.value;
  }

  labelValues(metric: string, label: string, labels: Labels = {}): string[] {
    const values = [...this.latest.values()]
      .filter((point) => point.metric === metric && matches(point.labels, labels))
      .flatMap((point) => point.labels[label] ?? []);
    return [...new Set(values)].sort();
  }

  gauge(metric: string, labels: Labels = {}): number | undefined {
    const points = this.series(metric, "gauge", labels);
    return points.length ? Math.max(...points.map((point) => point.value)) : undefined;
  }

  histogram(metric: string, labels: Labels = {}): Histogram | undefined {
    const histograms = this.series(metric, "histogram", labels).flatMap((point) => point.histogram ?? []);
    if (!histograms.length) return undefined;
    const bounds = [...new Set(histograms.flatMap((one) => one.buckets.map((bucket) => bucket.upTo)))].sort((a, b) => a - b);
    return {
      count: histograms.reduce((total, one) => total + one.count, 0),
      sum: histograms.reduce((total, one) => total + one.sum, 0),
      buckets: bounds.map((upTo) => ({
        upTo,
        count: histograms.reduce((total, one) => total + (one.buckets.find((bucket) => bucket.upTo === upTo)?.count ?? 0), 0),
      })),
    };
  }

  reportedAt(metric: string, labels: Labels = {}): number | undefined {
    const times = [...this.latest.values()]
      .filter((point) => point.metric === metric && matches(point.labels, labels))
      .map((point) => Number(point.time / NANOSECONDS_PER_MILLISECOND));
    return times.length ? Math.min(...times) : undefined;
  }

  labelNames(metric: string): string[] | undefined {
    const points = [...this.latest.values()].filter((point) => point.metric === metric);
    return points.length ? [...new Set(points.flatMap((point) => Object.keys(point.labels)))].sort() : undefined;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private series(metric: string, kind: Kind, labels: Labels) {
    return [...this.latest.values()].filter(
      (point) => point.metric === metric && point.kind === kind && matches(point.labels, labels),
    );
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    const path = new URL(req.url ?? "/", this.url).pathname;
    const push: RecordedPush = {
      path,
      authorization: req.headers.authorization,
      contentType: req.headers["content-type"],
      text: body,
      serviceName: undefined,
      instanceId: undefined,
      metrics: [],
    };

    const status =
      req.method !== "POST" || path !== TEST_GRAFANA.pushPath ? 404 : push.authorization !== this.authorization ? 401 : this.answer;
    if (status === 200) this.record(push);
    else this.refused.push(push);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end("{}");
  }

  private record(push: RecordedPush) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(push.text);
    } catch {
      parsed = undefined;
    }
    for (const resourceMetrics of list(field(parsed, "resourceMetrics"))) {
      const { labels, points } = pointsFrom(resourceMetrics);
      push.serviceName = labels["service.name"];
      push.instanceId = labels["service.instance.id"];
      for (const partial of points) {
        const point = { ...partial, instanceId: push.instanceId ?? "" };
        const key = seriesKey(point);
        const known = this.latest.get(key);
        if (!known || point.time >= known.time) this.latest.set(key, point);
        if (!push.metrics.includes(point.metric)) push.metrics.push(point.metric);
      }
    }
    this.pushes.push(push);
  }
}

function matches(actual: Labels, wanted: Labels) {
  return Object.entries(wanted).every(([key, value]) => actual[key] === value);
}
