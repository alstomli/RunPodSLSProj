"use client";

import { useSyncExternalStore } from "react";
import { isFinished } from "@/lib/image-view";
import type { CurrentVideos, VideoAllowance, VideoView } from "@/lib/video-view";
import { callApi } from "./call-api";

// What the Your Video panel and the Gallery's Make a Video buttons share: whether Videos are on, the
// User's unfinished Video, their completed Video, how a new Video ended if it failed or was cancelled, and
// how many Videos they have left.
export type VideoState = {
  loaded: boolean;
  videosOn: boolean;
  unfinished: VideoView | null;
  completed: VideoView | null;
  ended: VideoView | null;
  allowance: VideoAllowance | null;
};

const INITIAL: VideoState = { loaded: false, videosOn: false, unfinished: null, completed: null, ended: null, allowance: null };

let state = INITIAL;
const listeners = new Set<() => void>();

function update(changes: Partial<VideoState>) {
  state = { ...state, ...changes };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useVideos(): VideoState {
  return useSyncExternalStore(subscribe, () => state, () => INITIAL);
}

export async function loadVideos() {
  const result = await callApi<CurrentVideos>("/api/videos/current", { error: "" });
  if (result.ok) update({ loaded: true, videosOn: true, ...result.body });
  else if (result.body?.videosOff) update({ loaded: true, videosOn: false });
}

export function videoDeleted(id: string) {
  if (state.completed?.id === id) update({ completed: null });
  if (state.ended?.id === id) update({ ended: null });
}

export function videoChanged(video: VideoView) {
  if (!isFinished(video.status)) update({ unfinished: video, ended: null });
  else if (video.status === "completed") update({ unfinished: null, completed: video, ended: null });
  else update({ unfinished: null, ended: video });
}
