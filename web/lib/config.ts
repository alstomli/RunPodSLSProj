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
] as const;

const V1_ENDPOINT = { key: "RUNPOD_API_KEY", id: "RUNPOD_ENDPOINT_ID", base: "RUNPOD_API_BASE" } as const;

const V2_ENDPOINT = { key: "RUNPOD_API_KEY_V2", id: "RUNPOD_ENDPOINT_ID_V2", base: "RUNPOD_API_BASE_V2" } as const;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const endpoint = chosenEndpoint(env);
  const missing = [...REQUIRED, endpoint.key, endpoint.id].filter((name) => !env[name]?.trim());
  if (missing.length) {
    throw new Error(`Missing environment variable(s): ${missing.join(", ")}`);
  }
  const value = (name: string) => env[name]!.trim();
  const endpointId = value(endpoint.id);
  return {
    supabaseUrl: value("SUPABASE_URL"),
    supabaseAnonKey: value("SUPABASE_ANON_KEY"),
    supabaseServiceRoleKey: value("SUPABASE_SERVICE_ROLE_KEY"),
    runpodApiKey: value(endpoint.key),
    runpodEndpointId: endpointId,
    runpodApiBase: (env[endpoint.base]?.trim() || `https://api.runpod.ai/v2/${endpointId}`).replace(/\/+$/, ""),
    jobFollowerTimer: env.JOB_FOLLOWER?.trim().toLowerCase() !== "off",
    stopSignalsLeftToTheApp: Boolean(env.NEXT_MANUAL_SIG_HANDLE),
    jobLimits: {
      userLimit: positiveWholeNumber(env, "USER_LIMIT", 20),
      siteLimit: positiveWholeNumber(env, "SITE_LIMIT", 200),
    },
    metrics: metricsConfig(env),
  };
}

function chosenEndpoint(env: Record<string, string | undefined>) {
  const text = env.USE_V2_ENDPOINT?.trim() || "false";
  if (text !== "true" && text !== "false") {
    throw new Error(`USE_V2_ENDPOINT must be true or false, not "${text}"`);
  }
  return text === "true" ? V2_ENDPOINT : V1_ENDPOINT;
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
