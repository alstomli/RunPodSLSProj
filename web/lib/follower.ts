import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { UNFINISHED_STATUSES } from "./image-view";
import { IMAGES_BUCKET, IMAGES_TABLE, imageFilePath, type ImageRow } from "./images";
import {
  recordFollowerRunFailed,
  recordJobFinished,
  recordJobTimes,
  type FailureReason,
  type JobTimes,
} from "./metrics";
import { deleteExpiredImages, pruneCountedJobs, type RetentionOptions } from "./retention";
import { serviceClient } from "./service-client";
import { runpodClient, RunpodError, type Runpod, type RunpodJob, type RunpodStatus } from "./runpod";
import { errorMessage, field } from "./utils/unknown";

export type ProcessOptions = RetentionOptions;

export const RESULT_EXPIRED = "Runpod no longer has this Job (result expired).";

export const NEVER_SENT_AFTER_MS = 2 * 60_000;

export const NEVER_REACHED_RUNPOD = "The Job never reached Runpod (the server stopped before sending it). Try again.";

export async function processPendingJobs(options: ProcessOptions = {}): Promise<void> {
  let everyJobFollowed = false;
  try {
    everyJobFollowed = await followPendingJobs(options);
  } finally {
    if (!everyJobFollowed) recordFollowerRunFailed();
  }
}

async function followPendingJobs(options: ProcessOptions): Promise<boolean> {
  const service = serviceClient();
  await failJobsThatNeverReachedRunpod(service, options);
  await deleteExpiredImages(service, options);
  await pruneCountedJobs(service, options);

  const rows = await listUnfinishedJobs(service, options);
  const runpod = runpodClient();
  let everyJobFollowed = true;
  for (const row of rows) {
    try {
      await followJob(service, runpod, row);
    } catch (error) {
      everyJobFollowed = false;
      console.error(`Job follower: Image ${row.id} (Runpod Job ${row.runpod_job_id}): ${errorMessage(error)}`);
    }
  }
  return everyJobFollowed;
}

const UNFINISHED_JOBS_PER_PAGE = 500;

async function listUnfinishedJobs(service: SupabaseClient, { userId }: ProcessOptions): Promise<ImageRow[]> {
  const rows: ImageRow[] = [];
  for (;;) {
    let query = service
      .from(IMAGES_TABLE)
      .select()
      .in("status", UNFINISHED_STATUSES)
      .not("runpod_job_id", "is", null)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(UNFINISHED_JOBS_PER_PAGE);
    if (userId) query = query.eq("user_id", userId);
    const last = rows.at(-1);
    if (last) query = query.or(`created_at.lt."${last.created_at}",and(created_at.eq."${last.created_at}",id.lt.${last.id})`);
    const { data: page, error } = await query.overrideTypes<ImageRow[], { merge: false }>();
    if (error) throw new Error(`Couldn't list unfinished Jobs: ${error.message}`);
    rows.push(...page);
    if (page.length < UNFINISHED_JOBS_PER_PAGE) return rows;
  }
}

async function failJobsThatNeverReachedRunpod(service: SupabaseClient, { userId, now = Date.now() }: ProcessOptions) {
  let update = service
    .from(IMAGES_TABLE)
    .update({ status: "failed", error: NEVER_REACHED_RUNPOD, finished_at: new Date(now).toISOString() })
    .eq("status", "pending")
    .is("runpod_job_id", null)
    .lt("created_at", new Date(now - NEVER_SENT_AFTER_MS).toISOString());
  if (userId) update = update.eq("user_id", userId);
  const { data: failedByThisRun, error } = await update
    .select("user_id")
    .overrideTypes<Pick<ImageRow, "user_id">[], { merge: false }>();
  if (error) {
    console.error(`Job follower: couldn't fail Jobs that never reached Runpod: ${error.message}`);
    return;
  }
  for (const row of failedByThisRun) recordJobFinished(row.user_id, "failed", "never_reached_runpod");
}

type Outcome =
  | { status: "in_queue" | "in_progress" }
  | { status: "completed"; png: Buffer }
  | { status: "failed"; reason: string; failureReason: FailureReason }
  | { status: "cancelled"; reason: string };

const OUTCOMES: { [S in RunpodStatus]: (job: RunpodJob) => Outcome } = {
  IN_QUEUE: () => ({ status: "in_queue" }),
  IN_PROGRESS: () => ({ status: "in_progress" }),
  COMPLETED: (job) => {
    const workerError = reasonFrom(field(job.output, "error"));
    if (workerError) return { status: "failed", reason: workerError, failureReason: "worker_error" };
    const png = imageFrom(job.output);
    if (!png) return { status: "failed", reason: "The Worker finished but sent no image.", failureReason: "worker_error" };
    return { status: "completed", png };
  },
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

async function followJob(service: SupabaseClient, runpod: Runpod, row: ImageRow) {
  let outcome: Outcome;
  let times: JobTimes = {};
  try {
    const job = await runpod.status(row.runpod_job_id!);
    outcome = OUTCOMES[job.status](job);
    times = { waitSeconds: job.waitSeconds, runSeconds: job.runSeconds };
  } catch (error) {
    if (error instanceof RunpodError && error.status === 404) {
      outcome = { status: "failed", reason: RESULT_EXPIRED, failureReason: "result_expired" };
    } else {
      throw error;
    }
  }
  if (await record(service, row, outcome)) recordJobTimes(times);
}

async function record(service: SupabaseClient, row: ImageRow, outcome: Outcome): Promise<boolean> {
  const finishedAt = () => new Date().toISOString();
  switch (outcome.status) {
    case "in_queue":
    case "in_progress":
      if (outcome.status !== row.status) await updateUnfinished(service, row, { status: outcome.status });
      return false;
    case "completed": {
      const path = imageFilePath(row.user_id, row.id);
      const upload = await service.storage
        .from(IMAGES_BUCKET)
        .upload(path, outcome.png, { contentType: "image/png", upsert: true });
      if (upload.error) throw new Error(`Couldn't store the PNG: ${upload.error.message}`);
      const changes = { status: "completed", file_path: path, error: null, finished_at: finishedAt() } as const;
      if (!(await updateUnfinished(service, row, changes))) return false;
      recordJobFinished(row.user_id, "completed");
      return true;
    }
    case "failed": {
      const changes = { status: outcome.status, error: outcome.reason, finished_at: finishedAt() };
      if (!(await updateUnfinished(service, row, changes))) return false;
      recordJobFinished(row.user_id, "failed", outcome.failureReason);
      return true;
    }
    case "cancelled": {
      const changes = { status: outcome.status, error: outcome.reason, finished_at: finishedAt() };
      if (!(await updateUnfinished(service, row, changes))) return false;
      recordJobFinished(row.user_id, "cancelled");
      return true;
    }
  }
}

function reasonFrom(error: unknown): string | null {
  if (error === undefined || error === null || error === "") return null;
  let value: unknown = error;
  if (typeof error === "string") {
    try {
      value = JSON.parse(error);
    } catch {
      return error;
    }
  }
  if (value && typeof value === "object") {
    const message = field(value, "error_message") ?? field(value, "error");
    if (typeof message === "string" && message) return message;
    return JSON.stringify(value);
  }
  return typeof error === "string" ? error : JSON.stringify(error);
}

function imageFrom(output: unknown): Buffer | null {
  const base64 = field(output, "image_base64");
  if (typeof base64 !== "string" || !base64) return null;
  return Buffer.from(base64, "base64");
}

async function updateUnfinished(service: SupabaseClient, row: ImageRow, changes: Partial<ImageRow>) {
  const { data: changed, error } = await service
    .from(IMAGES_TABLE)
    .update(changes)
    .eq("id", row.id)
    .in("status", UNFINISHED_STATUSES)
    .select("id")
    .overrideTypes<Pick<ImageRow, "id">[], { merge: false }>();
  if (error) throw new Error(`Couldn't update the row: ${error.message}`);
  return changed.length > 0;
}

export const FOLLOW_INTERVAL_MS = 3000;

declare global {
  var runpodslsprojJobFollowerTimer: NodeJS.Timeout | undefined;
}

export function startJobFollower(intervalMs = FOLLOW_INTERVAL_MS) {
  if (globalThis.runpodslsprojJobFollowerTimer) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await processPendingJobs();
    } catch (error) {
      console.error(`Job follower: ${errorMessage(error)}`);
    } finally {
      running = false;
    }
  };
  globalThis.runpodslsprojJobFollowerTimer = setInterval(tick, intervalMs);
  globalThis.runpodslsprojJobFollowerTimer.unref();
  void tick();
}
