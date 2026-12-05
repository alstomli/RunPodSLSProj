"use client";

import { useEffect, useState } from "react";
import { downloadFileName } from "@/lib/download-name";
import { isFinished, STATUS_LABELS } from "@/lib/image-view";
import { videoFileUrl, type VideoView } from "@/lib/video-view";
import { callApi } from "./call-api";
import { formatElapsed, useElapsedSeconds } from "./current-job";
import { loadVideos, useVideos, videoChanged, videoDeleted } from "./video-store";

const POLL_MS = 2000;

export function YourVideo() {
  const { videosOn, unfinished, completed, ended } = useVideos();

  useEffect(() => {
    void loadVideos();
  }, []);

  useEffect(() => {
    if (!unfinished) return;
    let stopped = false;
    const timer = setTimeout(async () => {
      const result = await callApi<VideoView>(`/api/videos/${unfinished.id}`, { error: "" });
      if (stopped) return;
      // A server answer that isn't the Video (say it was cancelled and forgotten in another tab) means the
      // panel is out of date: load it again. With no answer at all, poll again.
      if (result.ok) videoChanged(result.body);
      else if (result.body) void loadVideos();
      else videoChanged({ ...unfinished });
    }, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [unfinished]);

  const newest = unfinished ?? ended ?? completed;
  if (!videosOn || !newest) return null;

  return (
    <section aria-labelledby="your-video-heading" style={{ display: "grid", gap: 8 }}>
      <h2 id="your-video-heading">Your Video</h2>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <VideoStatus video={newest} />
        {unfinished && <CancelButton key={unfinished.id} videoId={unfinished.id} />}
      </div>
      {ended && (
        <p className={ended.status === "failed" ? "error" : "muted"} data-testid="video-error">
          {ended.status === "failed" ? `Your new Video failed: ${ended.error ?? "no reason was given."}` : "Your new Video was cancelled."}
        </p>
      )}
      {completed && (
        <figure style={{ display: "grid", gap: 4 }}>
          <video
            key={completed.id}
            controls
            playsInline
            preload="metadata"
            src={videoFileUrl(completed.id)}
            width={completed.width ?? undefined}
            height={completed.height ?? undefined}
            style={{ width: "100%", height: "auto", border: "1px solid var(--border)", borderRadius: 6 }}
          />
          <figcaption>
            <span className="gallery-prompt">{completed.prompt}</span>
            <span className="muted">
              {" · "}Seed <span data-testid="video-seed">{completed.seed}</span>
            </span>
          </figcaption>
          <DownloadAndDelete video={completed} />
          <p className="muted">Videos are deleted after 7 days.</p>
        </figure>
      )}
    </section>
  );
}

function DownloadAndDelete({ video }: { video: VideoView }) {
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function deleteVideo() {
    if (!window.confirm("Delete this Video?")) return;
    setDeleting(true);
    setDeleteError(null);
    const result = await callApi(`/api/videos/${video.id}`, {
      method: "DELETE",
      error: "Couldn't delete the Video. Try again.",
      offlineError: "Can't reach the server to delete the Video.",
    });
    if (result.ok) return videoDeleted(video.id);
    setDeleting(false);
    setDeleteError(result.error);
  }

  return (
    <>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <a
          className="button"
          href={videoFileUrl(video.id, { download: true })}
          download={downloadFileName(video.prompt, video.seed, "video")}
        >
          Download
        </a>
        <button type="button" className="secondary" onClick={deleteVideo} disabled={deleting}>
          Delete
        </button>
      </div>
      {deleteError && (
        <p role="alert" className="error">
          {deleteError}
        </p>
      )}
    </>
  );
}

function VideoStatus({ video }: { video: VideoView }) {
  const finished = isFinished(video.status);
  const elapsed = useElapsedSeconds(video);
  return (
    <p role="status">
      <strong>{STATUS_LABELS[video.status]}</strong>
      <span className="muted">
        {" · "}
        {finished ? "took" : "elapsed"} <span data-testid="elapsed">{formatElapsed(elapsed)}</span>
      </span>
    </p>
  );
}

function CancelButton({ videoId }: { videoId: string }) {
  // After Runpod takes the cancel, the panel's polling sees the Video cancelled once the follower has.
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    setState("sending");
    setError(null);
    const result = await callApi(`/api/videos/${videoId}/cancel`, {
      method: "POST",
      error: "Couldn't cancel the Video. Try again.",
    });
    if (result.ok) {
      setState("sent");
      return;
    }
    setError(result.error);
    setState("idle");
  }

  return (
    <>
      <button
        type="button"
        onClick={cancel}
        disabled={state !== "idle"}
        style={{ background: "transparent", color: "var(--foreground)", borderColor: "var(--border)" }}
      >
        {state === "idle" ? "Cancel" : "Cancelling…"}
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </>
  );
}
