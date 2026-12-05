import { NextResponse, type NextRequest } from "next/server";
import { isFinished } from "@/lib/image-view";
import { runpodClient } from "@/lib/runpod";
import { notSignedIn, requestSession } from "@/lib/session";
import { errorMessage } from "@/lib/utils/unknown";
import { findOwnVideo, toVideoView, videosOff, videosOn } from "@/lib/videos";

// Asks Runpod to cancel the User's unfinished Video. As for Images, the follower then sees Runpod's CANCELLED
// and marks the Video cancelled (ADR 0003); the User keeps the Video they had before (ADR 0010).
export async function POST(request: NextRequest, ctx: RouteContext<"/api/videos/[id]/cancel">) {
  if (!videosOn()) return videosOff();
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());
  const row = await findOwnVideo(session, (await ctx.params).id);
  if (!row) return session.respond(NextResponse.json({ error: "There's no such Video." }, { status: 404 }));
  if (isFinished(row.status)) {
    return session.respond(NextResponse.json({ error: "The Video has already finished." }, { status: 409 }));
  }
  if (!row.runpod_job_id) {
    return session.respond(
      NextResponse.json({ error: "The Video has not reached Runpod yet. Try again in a moment." }, { status: 409 }),
    );
  }

  try {
    await runpodClient("video").cancel(row.runpod_job_id);
  } catch (error) {
    console.error(`Couldn't cancel Video ${row.id} (Runpod Job ${row.runpod_job_id}): ${errorMessage(error)}`);
    return session.respond(NextResponse.json({ error: "Runpod didn't take the cancel. Try again." }, { status: 502 }));
  }

  return session.respond(NextResponse.json(toVideoView(row), { status: 202 }));
}
