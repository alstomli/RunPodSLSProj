import "server-only";
import type { JobLimits } from "./limits";

export type Config = {
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceRoleKey: string;
  runpodEndpoints: { image: RunpodEndpoint; video: RunpodEndpoint | null };
  jobFollowerTimer: boolean;
  stopSignalsLeftToTheApp: boolean;
  jobLimits: JobLimits;
  videoLimits: JobLimits;
  metrics: MetricsConfig | null;
};

export type MetricsConfig = { pushIntervalMs: number };

export const ENDPOINT_NAMES = ["image", "video"] as const;

export type EndpointName = (typeof ENDPOINT_NAMES)[number];

export type RunpodEndpoint = { name: EndpointName; id: string; apiKey: string; apiBase: string };

export const GRAFANA_CLOUD_VARIABLES = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"] as const;

export const DEFAULT_PUSH_INTERVAL_MS = 60_000;

const REQUIRED = [
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
] as const;

const V1_ENDPOINT = { key: "RUNPOD_API_KEY", id: "RUNPOD_ENDPOINT_ID", base: "RUNPOD_API_BASE" } as const;

const V2_ENDPOINT = { key: "RUNPOD_API_KEY_V2", id: "RUNPOD_ENDPOINT_ID_V2", base: "RUNPOD_API_BASE_V2" } as const;

const VIDEO_ENDPOINT = { key: "RUNPOD_VIDEO_API_KEY", id: "RUNPOD_VIDEO_ENDPOINT_ID", base: "RUNPOD_VIDEO_API_BASE" } as const;

type EndpointVariables = { key: string; id: string; base: string };

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const image = chosenEndpoint(env);
  const video = env[VIDEO_ENDPOINT.id]?.trim() ? VIDEO_ENDPOINT : null;
  const missing = [...REQUIRED, image.key, image.id, ...(video ? [video.key] : [])].filter((name) => !env[name]?.trim());
  if (missing.length) {
    throw new Error(`Missing environment variable(s): ${missing.join(", ")}`);
  }
  const value = (name: string) => env[name]!.trim();
  const endpoint = (name: EndpointName, variables: EndpointVariables): RunpodEndpoint => {
    const id = value(variables.id);
    const apiBase = env[variables.base]?.trim() || `https://api.runpod.ai/v2/${id}`;
    return { name, id, apiKey: value(variables.key), apiBase: apiBase.replace(/\/+$/, "") };
  };
  return {
    supabaseUrl: value("SUPABASE_URL"),
    supabaseAnonKey: value("SUPABASE_ANON_KEY"),
    supabaseServiceRoleKey: value("SUPABASE_SERVICE_ROLE_KEY"),
    runpodEndpoints: { image: endpoint("image", image), video: video && endpoint("video", video) },
    jobFollowerTimer: env.JOB_FOLLOWER?.trim().toLowerCase() !== "off",
    stopSignalsLeftToTheApp: Boolean(env.NEXT_MANUAL_SIG_HANDLE),
    jobLimits: {
      userLimit: positiveWholeNumber(env, "USER_LIMIT", 20),
      siteLimit: positiveWholeNumber(env, "SITE_LIMIT", 200),
    },
    videoLimits: {
      userLimit: positiveWholeNumber(env, "USER_VIDEO_LIMIT", 3),
      siteLimit: positiveWholeNumber(env, "SITE_VIDEO_LIMIT", 30),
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
