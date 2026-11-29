import "server-only";
import type { JobLimits } from "./limits";

export type Config = {
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceRoleKey: string;
  runpodApiKey: string;
  runpodEndpointId: string;
  runpodApiBase: string;
  jobFollowerTimer: boolean;
  stopSignalsLeftToTheApp: boolean;
  jobLimits: JobLimits;
  metrics: MetricsConfig | null;
};

export type MetricsConfig = { pushIntervalMs: number };

export const GRAFANA_CLOUD_VARIABLES = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"] as const;

export const DEFAULT_PUSH_INTERVAL_MS = 60_000;

const REQUIRED = [
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "RUNPOD_API_KEY",
  "RUNPOD_ENDPOINT_ID",
] as const;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length) {
    throw new Error(`Missing environment variable(s): ${missing.join(", ")}`);
  }
  const value = (name: (typeof REQUIRED)[number]) => env[name]!.trim();
  const endpointId = value("RUNPOD_ENDPOINT_ID");
  return {
    supabaseUrl: value("SUPABASE_URL"),
    supabaseAnonKey: value("SUPABASE_ANON_KEY"),
    supabaseServiceRoleKey: value("SUPABASE_SERVICE_ROLE_KEY"),
    runpodApiKey: value("RUNPOD_API_KEY"),
    runpodEndpointId: endpointId,
    runpodApiBase: (env.RUNPOD_API_BASE?.trim() || `https://api.runpod.ai/v2/${endpointId}`).replace(/\/+$/, ""),
    jobFollowerTimer: env.JOB_FOLLOWER?.trim().toLowerCase() !== "off",
    stopSignalsLeftToTheApp: Boolean(env.NEXT_MANUAL_SIG_HANDLE),
    jobLimits: {
      userLimit: positiveWholeNumber(env, "USER_LIMIT", 20),
      siteLimit: positiveWholeNumber(env, "SITE_LIMIT", 200),
    },
    metrics: metricsConfig(env),
  };
}

function metricsConfig(env: Record<string, string | undefined>): MetricsConfig | null {
  const pushIntervalMs = positiveWholeNumber(env, "METRICS_PUSH_INTERVAL_MS", DEFAULT_PUSH_INTERVAL_MS);
  const missing = GRAFANA_CLOUD_VARIABLES.filter((name) => !env[name]?.trim());
  if (missing.length === GRAFANA_CLOUD_VARIABLES.length) return null;
  if (missing.length) throw new Error(`Missing environment variable(s): ${missing.join(", ")}`);
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ?? "";
  if (!URL.canParse(endpoint) || !/^https?:$/.test(new URL(endpoint).protocol)) {
    throw new Error(`OTEL_EXPORTER_OTLP_ENDPOINT must be an http or https URL, not "${endpoint}"`);
  }
  return { pushIntervalMs };
}

function positiveWholeNumber(env: Record<string, string | undefined>, name: string, fallback: number) {
  const text = env[name]?.trim();
  if (!text) return fallback;
  if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error(`${name} must be a positive whole number, not "${text}"`);
  }
  return Number(text);
}

let cached: Config | undefined;

export function config(): Config {
  return (cached ??= loadConfig());
}
