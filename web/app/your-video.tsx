"use client";

import { useEffect } from "react";
import { downloadFileName } from "@/lib/download-name";
import { isFinished, STATUS_LABELS } from "@/lib/image-view";
import { videoFileUrl, type VideoView } from "@/lib/video-view";
import { callApi } from "./call-api";
import { formatElapsed, useElapsedSeconds } from "./current-job";
import { loadVideos, useVideos, videoChanged } from "./video-store";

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
      if (!stopped) videoChanged(result.ok ? result.body : { ...unfinished });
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
      <VideoStatus video={newest} />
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
          <div>
            <a
              className="button"
              href={videoFileUrl(completed.id, { download: true })}
              download={downloadFileName(completed.prompt, completed.seed, "video")}
            >
              Download
            </a>
          </div>
        </figure>
      )}
    </section>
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
