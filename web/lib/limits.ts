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

export async function publishJobLimits({ userLimit, siteLimit }: JobLimits) {
  const { error } = await serviceClient()
    .from(JOB_LIMITS_TABLE)
    .upsert({ singleton: true, user_limit: userLimit, site_limit: siteLimit, updated_at: new Date().toISOString() });
  if (error) throw new Error(`Couldn't publish the Job limits: ${error.message}`);
}
