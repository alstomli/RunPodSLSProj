import type { ImageStatus } from "./image-view";
import type { LimitName } from "./limits";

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

export type VideoAllowance = {
  userLimit: number;
  left: number;
  limit: LimitName | null;
  retryAt: string | null;
};

export function videoRefusalMessage(limit: LimitName, { userLimit }: { userLimit: number }) {
  return limit === "site"
    ? "The site has reached its limit of Videos for now."
    : `You've reached the User Video limit of ${userLimit} Videos in 24 hours.`;
}

export type CurrentVideos = {
  unfinished: VideoView | null;
  completed: VideoView | null;
  ended: VideoView | null;
  allowance: VideoAllowance;
};

export const VIDEOS_OFF = "Videos are off on this site.";
