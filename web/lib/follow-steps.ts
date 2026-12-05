import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EndpointName } from "./config";
import { NEVER_REACHED_RUNPOD, NEVER_SENT_AFTER_MS, reasonFrom } from "./follow-rules";
import { UNFINISHED_STATUSES } from "./image-view";
import { recordJobFinished, type FailureReason } from "./metrics";
import type { RetentionOptions } from "./retention";
import type { RunpodJob, RunpodStatus } from "./runpod";

export type UnfinishedOutcome = { status: "in_queue" | "in_progress" };

export type EndedOutcome =
  | { status: "failed"; reason: string; failureReason: FailureReason }
  | { status: "cancelled"; reason: string };

export const OUTCOMES_UNLESS_COMPLETED: {
  [S in Exclude<RunpodStatus, "COMPLETED">]: (job: RunpodJob) => UnfinishedOutcome | EndedOutcome;
} = {
  IN_QUEUE: () => ({ status: "in_queue" }),
  IN_PROGRESS: () => ({ status: "in_progress" }),
  FAILED: (job) => ({
    status: "failed",
    reason: reasonFrom(job.error) ?? "The Job failed on Runpod.",
    failureReason: "failed_on_runpod",
  }),
  CANCELLED: (job) => ({ status: "cancelled", reason: reasonFrom(job.error) ?? "The Job was cancelled." }),
  TIMED_OUT: (job) => {
    const reason = reasonFrom(job.error);
    return { status: "failed", reason: `The Job timed out on Runpod${reason ? `: ${reason}` : "."}`, failureReason: "timed_out" };
  },
};

type FollowedTable = { table: string; endpoint: EndpointName; rows: string };

export async function failRowsThatNeverReachedRunpod(
  service: SupabaseClient,
  { table, endpoint, rows }: FollowedTable,
  { userId, now = Date.now() }: RetentionOptions,
) {
  let update = service
    .from(table)
    .update({ status: "failed", error: NEVER_REACHED_RUNPOD, finished_at: new Date(now).toISOString() })
    .eq("status", "pending")
    .is("runpod_job_id", null)
    .lt("created_at", new Date(now - NEVER_SENT_AFTER_MS).toISOString());
  if (userId) update = update.eq("user_id", userId);
  const { data: failedByThisRun, error } = await update
    .select("user_id")
    .overrideTypes<{ user_id: string }[], { merge: false }>();
  if (error) {
    console.error(`Job follower: couldn't fail ${rows} that never reached Runpod: ${error.message}`);
    return;
  }
  for (const row of failedByThisRun) recordJobFinished(endpoint, row.user_id, "failed", "never_reached_runpod");
}

export async function updateUnfinished(service: SupabaseClient, table: string, id: string, changes: object) {
  const { data: changed, error } = await service
    .from(table)
    .update(changes)
    .eq("id", id)
    .in("status", UNFINISHED_STATUSES)
    .select("id")
    .overrideTypes<{ id: string }[], { merge: false }>();
  if (error) throw new Error(`Couldn't update the row: ${error.message}`);
  return changed.length > 0;
}

export async function recordEnded(
  service: SupabaseClient,
  { table, endpoint }: FollowedTable,
  row: { id: string; user_id: string },
  outcome: EndedOutcome,
): Promise<boolean> {
  const changes = { status: outcome.status, error: outcome.reason, finished_at: new Date().toISOString() };
  if (!(await updateUnfinished(service, table, row.id, changes))) return false;
  if (outcome.status === "failed") recordJobFinished(endpoint, row.user_id, "failed", outcome.failureReason);
  else recordJobFinished(endpoint, row.user_id, "cancelled");
  return true;
}
