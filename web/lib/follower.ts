import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { UNFINISHED_STATUSES } from "./image-view";
import { IMAGES_BUCKET, IMAGES_TABLE, imageFilePath, type ImageRow } from "./images";
import { recordFollowerRunFailed, recordJobFinished, recordJobTimes, type JobTimes } from "./metrics";
import { reasonFrom, RESULT_EXPIRED } from "./follow-rules";
import {
  failRowsThatNeverReachedRunpod,
  OUTCOMES_UNLESS_COMPLETED,
  recordEnded,
  updateUnfinished,
  type EndedOutcome,
  type UnfinishedOutcome,
} from "./follow-steps";
import { deleteExpiredImages, deleteExpiredVideos, pruneCountedJobs, type RetentionOptions } from "./retention";
import { serviceClient } from "./service-client";
import { RESULT_EXPIRED_ON_RUNPOD, runpodClient, type Runpod, type RunpodJob, type RunpodStatus } from "./runpod";
import { errorMessage, field } from "./utils/unknown";
import { followPendingVideos } from "./video-follower";

export type ProcessOptions = RetentionOptions;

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
  await failRowsThatNeverReachedRunpod(service, FOLLOWED_IMAGES, options);
  await deleteExpiredImages(service, options);
  await deleteExpiredVideos(service, options);
  await pruneCountedJobs(service, options);

  const rows = await listUnfinishedJobs(service, options);
  const runpod = runpodClient("image");
  let everyJobFollowed = true;
  for (const row of rows) {
    try {
      await followJob(service, runpod, row);
    } catch (error) {
      everyJobFollowed = false;
      console.error(`Job follower: Image ${row.id} (Runpod Job ${row.runpod_job_id}): ${errorMessage(error)}`);
    }
  }
  if (!(await followPendingVideos(service, options))) everyJobFollowed = false;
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

const FOLLOWED_IMAGES = { table: IMAGES_TABLE, endpoint: "image", rows: "Jobs" } as const;

type Outcome = UnfinishedOutcome | { status: "completed"; png: Buffer } | EndedOutcome;

const OUTCOMES: { [S in RunpodStatus]: (job: RunpodJob) => Outcome } = {
  ...OUTCOMES_UNLESS_COMPLETED,
  COMPLETED: (job) => {
    const workerError = reasonFrom(field(job.output, "error"));
    if (workerError) return { status: "failed", reason: workerError, failureReason: "worker_error" };
    const png = imageFrom(job.output);
    if (!png) return { status: "failed", reason: "The Worker finished but sent no image.", failureReason: "worker_error" };
    return { status: "completed", png };
  },
};

async function followJob(service: SupabaseClient, runpod: Runpod, row: ImageRow) {
  let outcome: Outcome;
  let times: JobTimes = {};
  const job = await runpod.status(row.runpod_job_id!);
  if (job === RESULT_EXPIRED_ON_RUNPOD) {
    outcome = { status: "failed", reason: RESULT_EXPIRED, failureReason: "result_expired" };
  } else {
    outcome = OUTCOMES[job.status](job);
    times = { waitSeconds: job.waitSeconds, runSeconds: job.runSeconds };
  }
  if (await record(service, row, outcome)) recordJobTimes("image", times);
}

async function record(service: SupabaseClient, row: ImageRow, outcome: Outcome): Promise<boolean> {
  const finishedAt = () => new Date().toISOString();
  switch (outcome.status) {
    case "in_queue":
    case "in_progress":
      if (outcome.status !== row.status) await updateUnfinished(service, IMAGES_TABLE, row.id, { status: outcome.status });
      return false;
    case "completed": {
      const path = imageFilePath(row.user_id, row.id);
      const upload = await service.storage
        .from(IMAGES_BUCKET)
        .upload(path, outcome.png, { contentType: "image/png", upsert: true });
      if (upload.error) throw new Error(`Couldn't store the PNG: ${upload.error.message}`);
      const changes = { status: "completed", file_path: path, error: null, finished_at: finishedAt() } as const;
      if (!(await updateUnfinished(service, IMAGES_TABLE, row.id, changes))) return false;
      recordJobFinished("image", row.user_id, "completed");
      return true;
    }
    case "failed":
    case "cancelled":
      return recordEnded(service, FOLLOWED_IMAGES, row, outcome);
  }
}

function imageFrom(output: unknown): Buffer | null {
  const base64 = field(output, "image_base64");
  if (typeof base64 !== "string" || !base64) return null;
  return Buffer.from(base64, "base64");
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
