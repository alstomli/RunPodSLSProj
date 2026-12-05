"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ImageView } from "@/lib/image-view";
import { videoRefusalMessage, type VideoAllowance, type VideoView } from "@/lib/video-view";
import { callApi } from "./call-api";
import { withRetryTime } from "./generate-form";
import { ImageFile } from "./image-file";
import { loadVideos, useVideos, videoChanged } from "./video-store";

export const STILL_BEING_MADE = "Your Video is still being made.";

// Make a Video on a finished Image's Gallery card. Shows nothing while Videos are off.
export function MakeVideo({ image }: { image: ImageView }) {
  const { loaded, videosOn, unfinished, allowance } = useVideos();
  const [open, setOpen] = useState(false);
  if (!loaded || !videosOn) return null;
  const reason = unfinished !== null ? STILL_BEING_MADE : allowance?.limit ? limitReached(allowance) : null;

  return (
    <>
      <button type="button" className="secondary" disabled={reason !== null} onClick={() => setOpen(true)}>
        Make a Video
      </button>
      {reason && <p className="hint">{reason}</p>}
      {open && <MakeVideoForm image={image} onClose={() => setOpen(false)} />}
    </>
  );
}

function limitReached(allowance: VideoAllowance) {
  return withRetryTime(videoRefusalMessage(allowance.limit ?? "user", allowance), allowance.retryAt ?? undefined);
}

function videosLeft({ left }: VideoAllowance) {
  return `You have ${left} ${left === 1 ? "Video" : "Videos"} left in the 24 hours.`;
}

function MakeVideoForm({ image, onClose }: { image: ImageView; onClose: () => void }) {
  const { allowance } = useVideos();
  const dialog = useRef<HTMLDialogElement>(null);
  const [prompt, setPrompt] = useState(image.prompt);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!prompt.trim()) {
      setError("Type a prompt.");
      return;
    }
    setSending(true);
    const result = await callApi<VideoView>("/api/videos", {
      method: "POST",
      json: { sourceImageId: image.id, prompt },
      error: "Couldn't start the Video. Try again.",
    });
    setSending(false);
    if (!result.ok) {
      setError(result.body?.fields?.prompt ?? withRetryTime(result.error, result.body?.retryAt));
      void loadVideos();
      return;
    }
    videoChanged(result.body);
    void loadVideos();
    onClose();
  }

  return (
    <dialog ref={dialog} aria-labelledby={`make-video-${image.id}`} onClose={onClose} style={{ maxWidth: 480, width: "100%" }}>
      <form onSubmit={submit} style={{ display: "grid", gap: 12 }}>
        <h2 id={`make-video-${image.id}`}>Make a Video</h2>
        <ImageFile image={image} style={{ width: 160, height: "auto", border: "1px solid var(--border)", borderRadius: 6 }} />
        <label style={{ display: "grid", gap: 4 }}>
          Video prompt
          <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={3} />
        </label>
        <p className="hint">Describe how the scene should move. The Video is about 5 seconds long.</p>
        {allowance && <p className="hint" data-testid="videos-left">{videosLeft(allowance)}</p>}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <div style={{ display: "flex", gap: 8 }}>
          <button type="submit" disabled={sending}>
            {sending ? "Starting…" : "Generate Video"}
          </button>
          <button type="button" className="secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </form>
    </dialog>
  );
}
