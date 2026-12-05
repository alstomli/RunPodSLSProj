import { randomInt, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { config } from "@/lib/config";
import { findOwnImage, IMAGES_BUCKET } from "@/lib/images";
import { recordJobRefused } from "@/lib/metrics";
import { runpodClient } from "@/lib/runpod";
import { serviceClient } from "@/lib/service-client";
import { notSignedIn, requestSession } from "@/lib/session";
import { MAX_SEED } from "@/lib/settings";
import { errorMessage, field } from "@/lib/utils/unknown";
import { videoRefusalMessage } from "@/lib/video-view";
import {
  storeNewVideo,
  toVideoView,
  videoFilePath,
  VIDEOS_BUCKET,
  VIDEOS_TABLE,
  videosOff,
  videosOn,
  type VideoCheck,
  type VideoRow,
} from "@/lib/videos";

export async function POST(request: NextRequest) {
  if (!videosOn()) return videosOff();
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());
  const reply = (body: unknown, status: number) => session.respond(NextResponse.json(body, { status }));
  const noSuchImage = () => reply({ error: "There's no such finished Image." }, 404);
  const couldNotSave = () => reply({ error: "Couldn't start the Video. Try again." }, 500);

  const input = await request.json().catch(() => null);
  const promptValue = field(input, "prompt");
  const prompt = typeof promptValue === "string" ? promptValue.trim() : "";
  if (!prompt) {
    return reply({ error: "Some settings aren't valid.", fields: { prompt: "Type a prompt." } }, 400);
  }
  const sourceImageIdValue = field(input, "sourceImageId");
  const sourceImageId = typeof sourceImageIdValue === "string" ? sourceImageIdValue : "";

  const image = await findOwnImage(session, sourceImageId);
  if (!image || image.status !== "completed" || !image.file_path) return noSuchImage();
  const png = await session.supabase.storage.from(IMAGES_BUCKET).download(image.file_path);
  if (png.error || !png.data) {
    console.error(`Couldn't read the PNG of Image ${image.id} for a Video: ${png.error?.message}`);
    return noSuchImage();
  }

  const id = randomUUID();
  const seed = randomInt(0, MAX_SEED + 1);
  const { videoLimits } = config();
  let check: VideoCheck;
  try {
    check = await storeNewVideo(session.supabase, { id, sourceImageId: image.id, prompt, seed }, videoLimits);
  } catch (error) {
    console.error(`Couldn't store Video ${id}: ${errorMessage(error)}`);
    return couldNotSave();
  }
  if (!check.allowed) {
    if (check.reason === "limit") {
      recordJobRefused("video", session.user.id, check.limit);
      return reply(
        { error: videoRefusalMessage(check.limit, videoLimits), reason: "limit", limit: check.limit, retryAt: check.retryAt },
        429,
      );
    }
    return check.reason === "unfinished"
      ? reply({ error: "Your Video is still being made. Wait for it to finish.", reason: "unfinished" }, 409)
      : noSuchImage();
  }

  const stillUnsent = (client: SupabaseClient, changes: Partial<VideoRow>) =>
    client.from(VIDEOS_TABLE).update(changes).eq("id", id).eq("status", "pending").is("runpod_job_id", null);
  const failUnsent = async (reason: string) => {
    const failed = await stillUnsent(serviceClient(), { status: "failed", error: reason, finished_at: new Date().toISOString() });
    if (failed.error) console.error(`Couldn't mark Video ${id} failed: ${failed.error.message}`);
  };

  const upload = await serviceClient().storage.from(VIDEOS_BUCKET).createSignedUploadUrl(videoFilePath(session.user.id, id));
  if (upload.error || !upload.data) {
    console.error(`Couldn't create the upload URL for Video ${id}: ${upload.error?.message}`);
    await failUnsent("Couldn't prepare a place to store the Video.");
    return couldNotSave();
  }

  const runpod = runpodClient("video");
  let runpodJobId: string;
  try {
    runpodJobId = await runpod.submit({
      image_base64: Buffer.from(await png.data.arrayBuffer()).toString("base64"),
      prompt,
      seed,
      upload_url: upload.data.signedUrl,
    });
  } catch (error) {
    const refusal = errorMessage(error);
    console.error(`Runpod refused Video ${id}: ${refusal}`);
    await failUnsent(refusal);
    return reply({ error: "Runpod didn't accept the Video. Try again later.", id }, 502);
  }

  const { data, error } = await stillUnsent(session.supabase, { runpod_job_id: runpodJobId })
    .select()
    .maybeSingle<VideoRow>();
  if (error || !data) {
    console.error(`Couldn't record Runpod Job ${runpodJobId} on Video ${id}: ${error?.message ?? "row not pending"}`);
    await runpod.cancel(runpodJobId).catch(() => undefined);
    return couldNotSave();
  }
  return reply(toVideoView(data), 201);
}
