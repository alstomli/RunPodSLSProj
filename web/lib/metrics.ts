import "server-only";
import { randomUUID } from "node:crypto";
import type { Counter, Meter } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { config, type MetricsConfig } from "./config";

export const SERVICE_NAME = "runpodslsproj-web";

export const USER_ID_LABEL = "user.id";

const GRAFANA_FREE_PLAN_ACTIVE_SERIES = 10_000;

export const JOB_OUTCOMES = ["completed", "failed", "cancelled"] as const;

export type JobOutcome = (typeof JOB_OUTCOMES)[number];

type MetricDefinition = {
  name: string;
  kind: "counter";
  unit: string;
  description: string;
  namesUser: boolean;
  labels: Record<string, readonly string[]>;
};

export const METRICS = {
  jobsFinished: {
    name: "jobs.finished",
    kind: "counter",
    unit: "",
    description: "Jobs that completed, failed or were cancelled",
    namesUser: true,
    labels: { outcome: JOB_OUTCOMES },
  },
} as const satisfies Record<string, MetricDefinition>;

export function recordJobFinished(userId: string, outcome: JobOutcome) {
  running()?.instruments.jobsFinished.add(1, { [USER_ID_LABEL]: userId, outcome });
}

export function startMetrics() {
  running();
}

type Instruments = { jobsFinished: Counter };

type Running = { provider: MeterProvider; instruments: Instruments };

declare global {
  var runpodslsprojMetrics: Running | "off" | undefined;
}

function running(): Running | null {
  const state = (globalThis.runpodslsprojMetrics ??= start(config().metrics));
  return state === "off" ? null : state;
}

function start(settings: MetricsConfig | null): Running | "off" {
  if (!settings) return "off";
  const reader = new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter(),
    exportIntervalMillis: settings.pushIntervalMs,
  });
  const provider = new MeterProvider({
    resource: resourceFromAttributes({ "service.name": SERVICE_NAME, "service.instance.id": randomUUID() }),
    readers: [reader],
    views: Object.values(METRICS)
      .filter((metric) => metric.namesUser)
      .map((metric) => ({ instrumentName: metric.name, aggregationCardinalityLimit: GRAFANA_FREE_PLAN_ACTIVE_SERIES })),
  });
  return { provider, instruments: instruments(provider.getMeter(SERVICE_NAME)) };
}

function instruments(meter: Meter): Instruments {
  return { jobsFinished: counter(meter, METRICS.jobsFinished) };
}

function counter(meter: Meter, { name, unit, description }: MetricDefinition) {
  return meter.createCounter(name, { unit, description });
}
