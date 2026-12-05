import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ImageRow } from "./images";
import { serviceClient } from "./service-client";
import type { Settings } from "./settings";
import { trustedJson } from "./utils/unknown";

export const COUNTED_JOBS_TABLE = "counted_jobs";
export const JOB_LIMITS_TABLE = "job_limits";

export type JobLimits = { userLimit: number; siteLimit: number };

export type LimitName = "user" | "site";

export type LimitCheck =
  | { allowed: true; job: ImageRow }
  | { allowed: false; limit: LimitName; retryAt: string };

export type NewJob = Required<Settings> & { id: string };

export async function storeJobWithinLimits(
  supabase: SupabaseClient,
  job: NewJob,
  { userLimit, siteLimit }: JobLimits,
): Promise<LimitCheck> {
  const { data, error } = await supabase.rpc("create_pending_job", {
    ...job,
    user_limit: userLimit,
    site_limit: siteLimit,
  });
  if (error) throw new Error(`Couldn't store the Job: ${error.message}`);
  const result = trustedJson<{ allowed: true; image: ImageRow } | { allowed: false; limit: LimitName; retry_at: string }>(data);
  if (result.allowed) return { allowed: true, job: result.image };
  return { allowed: false, limit: result.limit, retryAt: new Date(result.retry_at).toISOString() };
}

export function refusalMessage(limit: LimitName, { userLimit }: Pick<JobLimits, "userLimit">) {
  return limit === "site"
    ? "The site has reached its limit of Jobs for now."
    : `You've reached the User limit of ${userLimit} Jobs in 24 hours.`;
}

const SITE_LIMIT_WINDOW_MS = 24 * 60 * 60_000;

const COUNT_TIME_LIMIT_MS = 5000;

export async function jobsCountedAgainstSiteLimit(now = Date.now()): Promise<number> {
  return countedAgainstSiteLimit(COUNTED_JOBS_TABLE, "Jobs", now);
}

export async function videosCountedAgainstSiteLimit(now = Date.now()): Promise<number> {
  return countedAgainstSiteLimit(COUNTED_VIDEOS_TABLE, "Video Jobs", now);
}

async function countedAgainstSiteLimit(table: string, what: string, now: number): Promise<number> {
  const { count, error } = await serviceClient()
    .from(table)
    .select("*", { count: "exact", head: true })
    .eq("refused", false)
    .gt("created_at", new Date(now - SITE_LIMIT_WINDOW_MS).toISOString())
    .abortSignal(AbortSignal.timeout(COUNT_TIME_LIMIT_MS));
  if (error || count === null) {
    throw new Error(`Couldn't count the ${what} against the Site limit: ${error?.message || "no count came back"}`);
  }
  return count;
}

export async function publishJobLimits({ userLimit, siteLimit }: JobLimits) {
  const { error } = await serviceClient()
    .from(JOB_LIMITS_TABLE)
    .upsert({ singleton: true, user_limit: userLimit, site_limit: siteLimit, updated_at: new Date().toISOString() });
  if (error) throw new Error(`Couldn't publish the Job limits: ${error.message}`);
}

export const VIDEO_LIMITS_TABLE = "video_limits";
export const COUNTED_VIDEOS_TABLE = "counted_videos";

export async function publishVideoLimits({ userLimit, siteLimit }: JobLimits) {
  const { error } = await serviceClient()
    .from(VIDEO_LIMITS_TABLE)
    .upsert({ singleton: true, user_limit: userLimit, site_limit: siteLimit, updated_at: new Date().toISOString() });
  if (error) throw new Error(`Couldn't publish the Video limits: ${error.message}`);
}
