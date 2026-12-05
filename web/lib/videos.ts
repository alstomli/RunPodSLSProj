import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { config } from "./config";
import { isImageId } from "./images";
import type { RequestSession } from "./session";
import { trustedJson } from "./utils/unknown";
import { VIDEOS_OFF, type VideoStatus, type VideoView } from "./video-view";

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

export type VideoCheck = { allowed: true; video: VideoRow } | { allowed: false; reason: "source_image" | "unfinished" };

export async function storeNewVideo(supabase: SupabaseClient, video: NewVideo): Promise<VideoCheck> {
  const { data, error } = await supabase.rpc("create_pending_video", {
    id: video.id,
    source_image_id: video.sourceImageId,
    prompt: video.prompt,
    seed: video.seed,
  });
  if (error) throw new Error(`Couldn't store the Video: ${error.message}`);
  return trustedJson<VideoCheck>(data);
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
