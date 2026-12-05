import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { config } from "./config";
import { isImageId } from "./images";
import type { JobLimits, LimitName } from "./limits";
import type { RequestSession } from "./session";
import { serviceClient } from "./service-client";
import { isOneOf, trustedJson } from "./utils/unknown";
import { VIDEOS_OFF, type VideoAllowance, type VideoStatus, type VideoView } from "./video-view";

export const VIDEOS_TABLE = "videos";
export const VIDEOS_BUCKET = "videos";

export type VideoRow = {
  id: string;
  user_id: string;
  source_image_id: string | null;
  runpod_job_id: string | null;
  status: VideoStatus;
  prompt: string;
  seed: number;
  width: number | null;
  height: number | null;
  frames: number | null;
  fps: number | null;
  size_bytes: number | null;
  error: string | null;
  file_path: string | null;
  created_at: string;
  finished_at: string | null;
};

export function videoFilePath(userId: string, videoId: string) {
  return `${userId}/${videoId}.mp4`;
}

export function videosOn(): boolean {
  return config().runpodEndpoints.video !== null;
}

export function videosOff() {
  return NextResponse.json({ error: VIDEOS_OFF, videosOff: true }, { status: 404 });
}

export async function findOwnVideo(session: Pick<RequestSession, "supabase">, id: string): Promise<VideoRow | null> {
  if (!isImageId(id)) return null;
  const { data, error } = await session.supabase.from(VIDEOS_TABLE).select().eq("id", id).maybeSingle<VideoRow>();
  if (error) console.error(`Couldn't read Video ${id}: ${error.message}`);
  return data;
}

export type NewVideo = { id: string; sourceImageId: string; prompt: string; seed: number };

export type VideoCheck =
  | { allowed: true; video: VideoRow }
  | { allowed: false; reason: "source_image" | "unfinished" }
  | { allowed: false; reason: "limit"; limit: LimitName; retryAt: string };

type StoredVideoCheck =
  | Exclude<VideoCheck, { reason: "limit" }>
  | { allowed: false; reason: "limit"; limit: LimitName; retry_at: string };

export async function storeNewVideo(
  supabase: SupabaseClient,
  video: NewVideo,
  { userLimit, siteLimit }: JobLimits,
): Promise<VideoCheck> {
  const { data, error } = await supabase.rpc("create_pending_video", {
    id: video.id,
    source_image_id: video.sourceImageId,
    prompt: video.prompt,
    seed: video.seed,
    user_limit: userLimit,
    site_limit: siteLimit,
  });
  if (error) throw new Error(`Couldn't store the Video: ${error.message}`);
  const result = trustedJson<StoredVideoCheck>(data);
  if (result.allowed || result.reason !== "limit") return result;
  return { allowed: false, reason: "limit", limit: result.limit, retryAt: new Date(result.retry_at).toISOString() };
}

export async function videoAllowance(supabase: SupabaseClient, { userLimit, siteLimit }: JobLimits): Promise<VideoAllowance> {
  const { data, error } = await supabase.rpc("video_allowance", { user_limit: userLimit, site_limit: siteLimit });
  if (error) throw new Error(`Couldn't read the Video allowance: ${error.message}`);
  const result = trustedJson<{ user_limit: number; left: number; limit: LimitName | null; retry_at: string | null }>(data);
  return {
    userLimit: result.user_limit,
    left: result.left,
    limit: result.limit,
    retryAt: result.retry_at === null ? null : new Date(result.retry_at).toISOString(),
  };
}

export function toVideoView(row: VideoRow, now = Date.now()): VideoView {
  const created = Date.parse(row.created_at);
  const end = row.finished_at ? Date.parse(row.finished_at) : now;
  return {
    id: row.id,
    status: row.status,
    prompt: row.prompt,
    sourceImageId: row.source_image_id,
    seed: Number(row.seed),
    width: row.width,
    height: row.height,
    frames: row.frames,
    fps: row.fps,
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    error: row.error,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    elapsedSeconds: Math.max(0, Math.round((end - created) / 1000)),
  };
}

export const ENDED_STATUSES = ["failed", "cancelled"] as const satisfies readonly VideoStatus[];

// A failed or cancelled Video is shown to its User once (ADR 0010): once a response has carried it in that
// final state, it is deleted with the service key, so the panel goes back to the User's last good Video.
export async function forgetIfEnded(row: VideoRow) {
  if (isOneOf(ENDED_STATUSES, row.status)) await deleteVideo(serviceClient(), row, ENDED_STATUSES);
}

// Deletes a Video's file, then its row while it still has one of the given statuses. Returns false when either
// step failed; a file that is already gone isn't a failure, so a second delete finishes what the first began.
export async function deleteVideo(
  service: SupabaseClient,
  row: Pick<VideoRow, "id" | "user_id">,
  statuses: readonly VideoRow["status"][],
): Promise<boolean> {
  const removed = await service.storage.from(VIDEOS_BUCKET).remove([videoFilePath(row.user_id, row.id)]);
  if (removed.error) {
    console.error(`Couldn't delete the file of Video ${row.id}: ${removed.error.message}`);
    return false;
  }
  const deleted = await service.from(VIDEOS_TABLE).delete().eq("id", row.id).in("status", statuses);
  if (deleted.error) {
    console.error(`Couldn't delete Video ${row.id}: ${deleted.error.message}`);
    return false;
  }
  return true;
}
