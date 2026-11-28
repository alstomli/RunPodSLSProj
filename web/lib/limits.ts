import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ImageRow } from "./images";
import { serviceClient } from "./service-client";
import type { Settings } from "./settings";
import { trustedJson } from "./utils/unknown";

export const COUNTED_JOBS_TABLE = "counted_jobs";
export const JOB_LIMITS_TABLE = "job_limits";

/** The most Jobs counted in any 24 hours: per User, and for all Users together. */
export type JobLimits = { userLimit: number; siteLimit: number };

export type LimitName = "user" | "site";

export type LimitCheck =
  | { allowed: true; job: ImageRow }
  | { allowed: false; limit: LimitName; retryAt: string };

export type NewJob = Required<Settings> & { id: string };

/**
 * Stores `job` as the signed-in User's pending Job if it is within the limits, in one database step that
 * serialises Job creation. Otherwise says which limit was hit and when the oldest counted Job leaves the
 * 24-hour window. The window is measured on the database's clock, and the limits can only be lowered
 * below the ones the server published at boot, so a User's own session can't go around them.
 */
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

/** What a User is told when their Job is refused at `limit`. The form adds the time to try again. */
export function refusalMessage(limit: LimitName, { userLimit }: JobLimits) {
  return limit === "site"
    ? "The site has reached its limit of Jobs for now."
    : `You've reached the User limit of ${userLimit} Jobs in 24 hours.`;
}

/** Writes the limits the server started with, so the database never allows more (service key, at boot). */
export async function publishJobLimits({ userLimit, siteLimit }: JobLimits) {
  const { error } = await serviceClient()
    .from(JOB_LIMITS_TABLE)
    .upsert({ singleton: true, user_limit: userLimit, site_limit: siteLimit, updated_at: new Date().toISOString() });
  if (error) throw new Error(`Couldn't publish the Job limits: ${error.message}`);
}
