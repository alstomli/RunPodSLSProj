import "server-only";
import { randomUUID } from "node:crypto";
import type { Counter, Histogram, Meter } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ExportResultCode } from "@opentelemetry/core";
import { MeterProvider, PeriodicExportingMetricReader, type PushMetricExporter } from "@opentelemetry/sdk-metrics";
import { config, ENDPOINT_NAMES, type EndpointName, type MetricsConfig } from "./config";
import { jobsCountedAgainstSiteLimit, videosCountedAgainstSiteLimit, type LimitName } from "./limits";
import { errorMessage } from "./utils/unknown";

export const SERVICE_NAME = "runpodslsproj-web";

export const USER_ID_LABEL = "user.id";

export const ENDPOINT_LABEL = "endpoint";

const GRAFANA_FREE_PLAN_ACTIVE_SERIES = 10_000;

export const JOB_OUTCOMES = ["completed", "failed", "cancelled"] as const;

export type JobOutcome = (typeof JOB_OUTCOMES)[number];

export const FAILURE_REASONS = [
  "worker_error",
  "timed_out",
  "failed_on_runpod",
  "result_expired",
  "never_reached_runpod",
] as const;

export type FailureReason = (typeof FAILURE_REASONS)[number];

export const JOB_LIMIT_NAMES = ["user", "site"] as const satisfies readonly LimitName[];

export const RUNPOD_CALLS = ["run", "status", "cancel"] as const;

export type RunpodCall = (typeof RUNPOD_CALLS)[number];

const HTTP_STATUSES = Array.from({ length: 500 }, (_, index) => String(100 + index));

export const RUNPOD_UNREACHABLE = "unreachable";

export const RUNPOD_STATUS_OUTSIDE_HTTP = "other";

export const RUNPOD_CALL_STATUSES: readonly string[] = [...HTTP_STATUSES, RUNPOD_UNREACHABLE, RUNPOD_STATUS_OUTSIDE_HTTP];

export type MetricDefinition = {
  name: string;
  kind: "counter" | "gauge" | "histogram";
  unit: string;
  description: string;
  namesUser: boolean;
  labels: Record<string, readonly string[]>;
};

export const JOB_TIME_BUCKETS_SECONDS = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600] as const;

export const METRICS = {
  jobsFinished: {
    name: "jobs.finished",
    kind: "counter",
    unit: "",
    description: "Jobs that completed, failed or were cancelled",
    namesUser: true,
    labels: { [ENDPOINT_LABEL]: ENDPOINT_NAMES, outcome: JOB_OUTCOMES, reason: FAILURE_REASONS },
  },
  jobsRefused: {
    name: "jobs.refused",
    kind: "counter",
    unit: "",
    description: "Jobs turned away by the User limit or the Site limit",
    namesUser: true,
    labels: { [ENDPOINT_LABEL]: ENDPOINT_NAMES, limit: JOB_LIMIT_NAMES },
  },
  siteLimit: {
    name: "site.limit",
    kind: "gauge",
    unit: "",
    description: "The Site limit: the most Jobs Runpod may accept in any 24 hours from all Users together",
    namesUser: false,
    labels: {},
  },
  siteJobsCounted: {
    name: "site.jobs.counted",
    kind: "gauge",
    unit: "",
    description: "Jobs counted against the Site limit in the last 24 hours",
    namesUser: false,
    labels: {},
  },
  siteVideoLimit: {
    name: "site.video.limit",
    kind: "gauge",
    unit: "",
    description: "The Site Video limit: the most Video Jobs Runpod may accept in any 24 hours from all Users together",
    namesUser: false,
    labels: {},
  },
  siteVideosCounted: {
    name: "site.videos.counted",
    kind: "gauge",
    unit: "",
    description: "Video Jobs counted against the Site Video limit in the last 24 hours",
    namesUser: false,
    labels: {},
  },
  jobWait: {
    name: "job.wait",
    kind: "histogram",
    unit: "s",
    description: "Wait of finished Jobs: from Runpod accepting a Job until a Worker starts it",
    namesUser: false,
    labels: { [ENDPOINT_LABEL]: ENDPOINT_NAMES },
  },
  jobRun: {
    name: "job.run",
    kind: "histogram",
    unit: "s",
    description: "Run time of finished Jobs: how long a Worker spent on a Job",
    namesUser: false,
    labels: { [ENDPOINT_LABEL]: ENDPOINT_NAMES },
  },
  runpodCallsFailed: {
    name: "runpod.calls.failed",
    kind: "counter",
    unit: "",
    description: "Calls to Runpod that ended in an error after their retries",
    namesUser: false,
    labels: { [ENDPOINT_LABEL]: ENDPOINT_NAMES, call: RUNPOD_CALLS, status: RUNPOD_CALL_STATUSES },
  },
  followerRunsFailed: {
    name: "follower.runs.failed",
    kind: "counter",
    unit: "",
    description: "Job follower runs that threw or left a Job unfollowed",
    namesUser: false,
    labels: {},
  },
} as const satisfies Record<string, MetricDefinition>;

export function recordJobFinished(endpoint: EndpointName, userId: string, outcome: "failed", reason: FailureReason): void;
export function recordJobFinished(endpoint: EndpointName, userId: string, outcome: Exclude<JobOutcome, "failed">): void;
export function recordJobFinished(endpoint: EndpointName, userId: string, outcome: JobOutcome, reason?: FailureReason) {
  record(({ jobsFinished }) =>
    jobsFinished.add(1, { [USER_ID_LABEL]: userId, [ENDPOINT_LABEL]: endpoint, outcome, ...(reason && { reason }) }),
  );
}

export function recordJobRefused(endpoint: EndpointName, userId: string, limit: LimitName) {
  record(({ jobsRefused }) => jobsRefused.add(1, { [USER_ID_LABEL]: userId, [ENDPOINT_LABEL]: endpoint, limit }));
}

export type JobTimes = { waitSeconds?: number; runSeconds?: number };

export function recordJobTimes(endpoint: EndpointName, { waitSeconds, runSeconds }: JobTimes) {
  const labels = { [ENDPOINT_LABEL]: endpoint };
  record(({ jobWait, jobRun }) => {
    if (waitSeconds !== undefined) jobWait.record(waitSeconds, labels);
    if (runSeconds !== undefined) jobRun.record(runSeconds, labels);
  });
}

export function recordRunpodCallFailed(endpoint: EndpointName, call: RunpodCall, httpStatus: number | undefined) {
  const status = httpStatus === undefined ? RUNPOD_UNREACHABLE : httpStatusLabel(httpStatus);
  record(({ runpodCallsFailed }) => runpodCallsFailed.add(1, { [ENDPOINT_LABEL]: endpoint, call, status }));
}

export function recordFollowerRunFailed() {
  record(({ followerRunsFailed }) => followerRunsFailed.add(1));
}

function httpStatusLabel(httpStatus: number) {
  const sent = String(httpStatus);
  return HTTP_STATUSES.includes(sent) ? sent : RUNPOD_STATUS_OUTSIDE_HTTP;
}

export function startMetrics() {
  running();
}

export const LAST_PUSH_TIME_LIMIT_MS = 5000;

export async function stopMetrics(timeLimitMs = LAST_PUSH_TIME_LIMIT_MS) {
  const state = globalThis.runpodslsprojMetrics;
  if (!state || state === "off" || state.stopping) return;
  state.stopping = true;
  let timer: NodeJS.Timeout | undefined;
  const timeLimit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeLimitMs);
  });
  try {
    await Promise.race([state.provider.shutdown(), timeLimit]);
  } catch (error) {
    logOccasionally(state, `the last push failed: ${errorMessage(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

type Instruments = {
  jobsFinished: Counter;
  jobsRefused: Counter;
  jobWait: Histogram;
  jobRun: Histogram;
  runpodCallsFailed: Counter;
  followerRunsFailed: Counter;
};

type Running = { provider: MeterProvider; instruments: Instruments; stopping: boolean; lastLoggedAt: number | undefined };

const LOG_AT_MOST_EVERY_MS = 10 * 60_000;

function logOccasionally(state: Running, message: string) {
  const now = Date.now();
  if (state.lastLoggedAt !== undefined && now - state.lastLoggedAt < LOG_AT_MOST_EVERY_MS) return;
  state.lastLoggedAt = now;
  console.error(`Metrics: ${message}`);
}

function record(measurement: (instruments: Instruments) => void) {
  try {
    const state = running();
    if (state) measurement(state.instruments);
  } catch (error) {
    console.error(`Metrics: couldn't record: ${errorMessage(error)}`);
  }
}

function reportingFailedPushes(exporter: OTLPMetricExporter, failed: (reason: string) => void): PushMetricExporter {
  return {
    export: (metrics, done) =>
      exporter.export(metrics, (result) => {
        if (result.code !== ExportResultCode.SUCCESS) failed(result.error ? errorMessage(result.error) : "no reason given");
        done(result);
      }),
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
    selectAggregation: (instrumentType) => exporter.selectAggregation(instrumentType),
    selectAggregationTemporality: (instrumentType) => exporter.selectAggregationTemporality(instrumentType),
  };
}

declare global {
  var runpodslsprojMetrics: Running | "off" | undefined;
}

function running(): Running | null {
  const state = (globalThis.runpodslsprojMetrics ??= start(config().metrics));
  return state === "off" ? null : state;
}

function start(settings: MetricsConfig | null): Running | "off" {
  if (!settings) return "off";
  const exporter = reportingFailedPushes(new OTLPMetricExporter(), (reason) =>
    logOccasionally(state, `a push to Grafana Cloud failed (${reason}); a later failure is logged at most every ${LOG_AT_MOST_EVERY_MS / 60_000} minutes`),
  );
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: settings.pushIntervalMs });
  const provider = new MeterProvider({
    resource: resourceFromAttributes({ "service.name": SERVICE_NAME, "service.instance.id": randomUUID() }),
    readers: [reader],
    views: Object.values(METRICS)
      .filter((metric) => metric.namesUser)
      .map((metric) => ({ instrumentName: metric.name, aggregationCardinalityLimit: GRAFANA_FREE_PLAN_ACTIVE_SERIES })),
  });
  const meter = provider.getMeter(SERVICE_NAME);
  const state: Running = { provider, instruments: instruments(meter), stopping: false, lastLoggedAt: undefined };
  readWhenPushed(meter, state);
  return state;
}

function readWhenPushed(meter: Meter, state: Running) {
  gauge(meter, state, METRICS.siteLimit, () => config().jobLimits.siteLimit);
  gauge(meter, state, METRICS.siteJobsCounted, () => jobsCountedAgainstSiteLimit());
  gauge(meter, state, METRICS.siteVideoLimit, () => config().videoLimits.siteLimit);
  gauge(meter, state, METRICS.siteVideosCounted, () => videosCountedAgainstSiteLimit());
}

function gauge(meter: Meter, state: Running, { name, unit, description }: MetricDefinition, read: () => number | Promise<number>) {
  meter.createObservableGauge(name, { unit, description }).addCallback(async (push) => {
    try {
      push.observe(await read());
    } catch (error) {
      logOccasionally(state, `${name} is left out of a push: ${errorMessage(error)}`);
    }
  });
}

function instruments(meter: Meter): Instruments {
  return {
    jobsFinished: counter(meter, METRICS.jobsFinished),
    jobsRefused: counter(meter, METRICS.jobsRefused),
    runpodCallsFailed: counter(meter, METRICS.runpodCallsFailed),
    followerRunsFailed: counter(meter, METRICS.followerRunsFailed),
    jobWait: jobTimeHistogram(meter, METRICS.jobWait),
    jobRun: jobTimeHistogram(meter, METRICS.jobRun),
  };
}

function jobTimeHistogram(meter: Meter, { name, unit, description }: MetricDefinition) {
  return meter.createHistogram(name, { unit, description, advice: { explicitBucketBoundaries: [...JOB_TIME_BUCKETS_SECONDS] } });
}

function counter(meter: Meter, { name, unit, description, namesUser, labels }: MetricDefinition) {
  const created = meter.createCounter(name, { unit, description });
  const hasOneSeriesOnly = !namesUser && Object.keys(labels).length === 0;
  if (hasOneSeriesOnly) created.add(0);
  return created;
}
