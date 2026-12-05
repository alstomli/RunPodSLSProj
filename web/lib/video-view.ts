import type { ImageStatus } from "./image-view";

export type VideoStatus = ImageStatus;

export function videoFileUrl(videoId: string, { download = false } = {}) {
  return `/api/videos/${videoId}/file${download ? "?download=1" : ""}`;
}

export type VideoView = {
  id: string;
  status: VideoStatus;
  prompt: string;
  sourceImageId: string | null;
  seed: number;
  width: number | null;
  height: number | null;
  frames: number | null;
  fps: number | null;
  sizeBytes: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  elapsedSeconds: number;
};

export type CurrentVideos = { unfinished: VideoView | null; completed: VideoView | null };

export const VIDEOS_OFF = "Videos are off on this site.";
