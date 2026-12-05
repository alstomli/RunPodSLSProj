import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config";
import { NEVER_REACHED_RUNPOD, NEVER_SENT_AFTER_MS, reasonFrom, RESULT_EXPIRED } from "./follow-rules";
import { UNFINISHED_STATUSES } from "./image-view";
import { recordJobFinished, recordJobTimes, type FailureReason, type JobTimes } from "./metrics";
import type { RetentionOptions } from "./retention";
import { RESULT_EXPIRED_ON_RUNPOD, runpodClient, type Runpod, type RunpodJob, type RunpodStatus } from "./runpod";
import { COUNTED_VIDEOS_TABLE } from "./limits";
import { errorMessage, field } from "./utils/unknown";
import { deleteVideo, videoFilePath, VIDEOS_BUCKET, VIDEOS_TABLE, type VideoRow } from "./videos";

export const VIDEO_NOT_UPLOADED = "The Worker finished, but the Video never arrived in Storage (its upload failed).";

export const VIDEO_SIZE_MISMATCH = "The Worker finished, but the Video in Storage isn't the size the Worker reported.";

// Follows unfinished Videos the way the Image follower follows Images (ADR 0003): every write is conditional
// on the row still being unfinished, so running it twice, or in two copies of the app, is harmless.
// Returns false when some Video couldn't be followed this time.
export async function followPendingVideos(service: SupabaseClient, options: RetentionOptions): Promise<boolean> {
  const endpoint = config().runpodEndpoints.video;
  if (!endpoint) return true;
  await failVideosThatNeverReachedRunpod(service, options);

  const rows = await listUnfinishedVideos(service, options);
  const runpod = runpodClient(endpoint);
  let everyVideoFollowed = true;
  for (const row of rows) {
    try {
      await followVideo(service, runpod, row);
    } catch (error) {
      everyVideoFollowed = false;
      console.error(`Job follower: Video ${row.id} (Runpod Job ${row.runpod_job_id}): ${errorMessage(error)}`);
    }
  }
  if (!(await deleteReplacedVideos(service, options))) everyVideoFollowed = false;
  if (!(await deleteFilesNoVideoOwns(service, options))) everyVideoFollowed = false;
  return everyVideoFollowed;
}

// A User keeps one Video (ADR 0010): once a new Video is completed, every older completed Video of theirs is
// deleted, file first, then row. This runs on every pass, not only right after a Video completes, so a
// follower that stopped between the two steps finishes the job next time, and two passes at once are harmless.
async function deleteReplacedVideos(service: SupabaseClient, { userId }: RetentionOptions): Promise<boolean> {
  let query = service
    .from(VIDEOS_TABLE)
    .select("id, user_id")
    .eq("status", "completed")
    .order("user_id", { ascending: true })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1000);
  if (userId) query = query.eq("user_id", userId);
  type Completed = Pick<VideoRow, "id" | "user_id">;
  const { data, error } = await query.overrideTypes<Completed[], { merge: false }>();
  if (error) {
    console.error(`Job follower: couldn't list completed Videos: ${error.message}`);
    return false;
  }
  let everyOneDeleted = true;
  const usersSeen = new Set<string>();
  for (const row of data) {
    if (!usersSeen.has(row.user_id)) {
      usersSeen.add(row.user_id); // their newest completed Video, which they keep
      continue;
    }
    if (!(await deleteVideo(service, row, ["completed"]))) everyOneDeleted = false;
  }
  return everyOneDeleted;
}

const SIGNED_UPLOAD_URL_LIFETIME_MS = 2 * 60 * 60_000;

const LATE_UPLOAD_GRACE_MS = 30 * 60_000;

async function deleteFilesNoVideoOwns(service: SupabaseClient, { userId, now = Date.now() }: RetentionOptions): Promise<boolean> {
  const uploadsStillPossibleSince = new Date(now - SIGNED_UPLOAD_URL_LIFETIME_MS - LATE_UPLOAD_GRACE_MS).toISOString();
  let query = service.from(COUNTED_VIDEOS_TABLE).select("video_id, user_id").gt("created_at", uploadsStillPossibleSince);
  if (userId) query = query.eq("user_id", userId);
  type Counted = { video_id: string; user_id: string };
  const { data: recent, error } = await query.overrideTypes<Counted[], { merge: false }>();
  if (error) {
    console.error(`Job follower: couldn't list recent Video Jobs: ${error.message}`);
    return false;
  }
  if (recent.length === 0) return true;
  const { data: owned, error: ownedError } = await service
    .from(VIDEOS_TABLE)
    .select("id")
    .in("id", recent.map((counted) => counted.video_id))
    .overrideTypes<Pick<VideoRow, "id">[], { merge: false }>();
  if (ownedError) {
    console.error(`Job follower: couldn't list recent Videos: ${ownedError.message}`);
    return false;
  }
  const ownedIds = new Set(owned.map((row) => row.id));
  const unowned = recent
    .filter((counted) => !ownedIds.has(counted.video_id))
    .map((counted) => videoFilePath(counted.user_id, counted.video_id));
  if (unowned.length === 0) return true;
  const removed = await service.storage.from(VIDEOS_BUCKET).remove(unowned);
  if (removed.error) {
    console.error(`Job follower: couldn't delete Video files that no Video owns: ${removed.error.message}`);
    return false;
  }
  return true;
}

async function listUnfinishedVideos(service: SupabaseClient, { userId }: RetentionOptions): Promise<VideoRow[]> {
  // At most one unfinished Video per User, so one page holds them while there are fewer Users than this.
  let query = service
    .from(VIDEOS_TABLE)
    .select()
    .in("status", UNFINISHED_STATUSES)
    .not("runpod_job_id", "is", null)
    .order("created_at", { ascending: true })
    .limit(1000);
  if (userId) query = query.eq("user_id", userId);
  const { data, error } = await query.overrideTypes<VideoRow[], { merge: false }>();
  if (error) throw new Error(`Couldn't list unfinished Videos: ${error.message}`);
  return data;
}

async function failVideosThatNeverReachedRunpod(service: SupabaseClient, { userId, now = Date.now() }: RetentionOptions) {
  let update = service
    .from(VIDEOS_TABLE)
    .update({ status: "failed", error: NEVER_REACHED_RUNPOD, finished_at: new Date(now).toISOString() })
    .eq("status", "pending")
    .is("runpod_job_id", null)
    .lt("created_at", new Date(now - NEVER_SENT_AFTER_MS).toISOString());
  if (userId) update = update.eq("user_id", userId);
  const { data, error } = await update.select("user_id").overrideTypes<Pick<VideoRow, "user_id">[], { merge: false }>();
  if (error) {
    console.error(`Job follower: couldn't fail Videos that never reached Runpod: ${error.message}`);
    return;
  }
  for (const row of data) recordJobFinished("video", row.user_id, "failed", "never_reached_runpod");
}

type Facts = Pick<VideoRow, "width" | "height" | "frames" | "fps"> & { sizeBytes: number | null };

type Outcome =
  | { status: "in_queue" | "in_progress" }
  | { status: "completed"; facts: Facts }
  | { status: "failed"; reason: string; failureReason: FailureReason }
  | { status: "cancelled"; reason: string };

const OUTCOMES: { [S in RunpodStatus]: (job: RunpodJob) => Outcome } = {
  IN_QUEUE: () => ({ status: "in_queue" }),
  IN_PROGRESS: () => ({ status: "in_progress" }),
  COMPLETED: (job) => {
    const workerError = reasonFrom(field(job.output, "error"));
    if (workerError) return { status: "failed", reason: workerError, failureReason: "worker_error" };
    return { status: "completed", facts: factsFrom(job.output) };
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

function wholeNumber(value: unknown, min: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : null;
}

function factsFrom(output: unknown): Facts {
  return {
    width: wholeNumber(field(output, "width"), 1),
    height: wholeNumber(field(output, "height"), 1),
    frames: wholeNumber(field(output, "frames"), 1),
    fps: wholeNumber(field(output, "fps"), 1),
    sizeBytes: wholeNumber(field(output, "size_bytes"), 0),
  };
}

async function followVideo(service: SupabaseClient, runpod: Runpod, row: VideoRow) {
  let outcome: Outcome;
  let times: JobTimes = {};
  const job = await runpod.status(row.runpod_job_id!);
  if (job === RESULT_EXPIRED_ON_RUNPOD) {
    outcome = { status: "failed", reason: RESULT_EXPIRED, failureReason: "result_expired" };
  } else {
    outcome = OUTCOMES[job.status](job);
    times = { waitSeconds: job.waitSeconds, runSeconds: job.runSeconds };
  }
  if (outcome.status === "completed") outcome = await checkTheUpload(service, row, outcome.facts);
  if (await record(service, row, outcome)) recordJobTimes("video", times);
}

// The Worker uploads the MP4 itself (ADR 0012), so the Video is completed only once its file is in Storage.
async function checkTheUpload(service: SupabaseClient, row: VideoRow, facts: Facts): Promise<Outcome> {
  const { data, error } = await service.storage.from(VIDEOS_BUCKET).info(videoFilePath(row.user_id, row.id));
  if (error) {
    const status = field(error, "status");
    const code = field(error, "code");
    const missing = code === "NoSuchKey" || code === "not_found" || status === 404 || status === 400;
    if (!missing) throw new Error(`Couldn't check the Video's file: ${error.message}`);
    return { status: "failed", reason: VIDEO_NOT_UPLOADED, failureReason: "worker_error" };
  }
  const stored = wholeNumber(field(data, "size"), 0);
  if (facts.sizeBytes !== null && stored !== null && stored !== facts.sizeBytes) {
    return { status: "failed", reason: VIDEO_SIZE_MISMATCH, failureReason: "worker_error" };
  }
  return { status: "completed", facts: { ...facts, sizeBytes: stored ?? facts.sizeBytes } };
}

async function record(service: SupabaseClient, row: VideoRow, outcome: Outcome): Promise<boolean> {
  const finishedAt = () => new Date().toISOString();
  switch (outcome.status) {
    case "in_queue":
    case "in_progress":
      if (outcome.status !== row.status) await updateUnfinished(service, row, { status: outcome.status });
      return false;
    case "completed": {
      const { sizeBytes, ...facts } = outcome.facts;
      const changes: Partial<VideoRow> = {
        status: "completed",
        file_path: videoFilePath(row.user_id, row.id),
        ...facts,
        size_bytes: sizeBytes,
        error: null,
        finished_at: finishedAt(),
      };
      if (!(await updateUnfinished(service, row, changes))) return false;
      recordJobFinished("video", row.user_id, "completed");
      return true;
    }
    case "failed": {
      const changes = { status: outcome.status, error: outcome.reason, finished_at: finishedAt() };
      if (!(await updateUnfinished(service, row, changes))) return false;
      recordJobFinished("video", row.user_id, "failed", outcome.failureReason);
      return true;
    }
    case "cancelled": {
      const changes = { status: outcome.status, error: outcome.reason, finished_at: finishedAt() };
      if (!(await updateUnfinished(service, row, changes))) return false;
      recordJobFinished("video", row.user_id, "cancelled");
      return true;
    }
  }
}

async function updateUnfinished(service: SupabaseClient, row: VideoRow, changes: Partial<VideoRow>) {
  const { data: changed, error } = await service
    .from(VIDEOS_TABLE)
    .update(changes)
    .eq("id", row.id)
    .in("status", UNFINISHED_STATUSES)
    .select("id")
    .overrideTypes<Pick<VideoRow, "id">[], { merge: false }>();
  if (error) throw new Error(`Couldn't update the Video: ${error.message}`);
  return changed.length > 0;
}
