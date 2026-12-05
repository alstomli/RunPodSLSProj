import { NextResponse, type NextRequest } from "next/server";
import { isFinished, UNFINISHED_STATUSES } from "@/lib/image-view";
import { recordJobFinished } from "@/lib/metrics";
import { runpodClient } from "@/lib/runpod";
import { serviceClient } from "@/lib/service-client";
import { notSignedIn, requestSession } from "@/lib/session";
import { errorMessage } from "@/lib/utils/unknown";
import { findOwnVideo, forgetIfEnded, toVideoView, VIDEOS_TABLE, videosOff, videosOn, type VideoRow } from "@/lib/videos";

const CANCELLED_BY_USER = "You cancelled this Video.";

// Cancels the User's unfinished Video on Runpod and marks it cancelled at once. The response carries it in
// its final state, so it is then forgotten (ADR 0010) and the User keeps the Video they had before.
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

  // Conditional on the row still being unfinished (ADR 0003): if the follower finished it meanwhile, that outcome stands.
  const { data: cancelled, error } = await serviceClient()
    .from(VIDEOS_TABLE)
    .update({ status: "cancelled", error: CANCELLED_BY_USER, finished_at: new Date().toISOString() })
    .eq("id", row.id)
    .in("status", UNFINISHED_STATUSES)
    .select()
    .maybeSingle<VideoRow>();
  if (error) {
    console.error(`Couldn't mark Video ${row.id} cancelled: ${error.message}`);
    return session.respond(NextResponse.json({ error: "Couldn't cancel the Video. Try again." }, { status: 500 }));
  }
  if (cancelled) recordJobFinished("video", row.user_id, "cancelled");
  const latest = cancelled ?? (await findOwnVideo(session, row.id));
  if (!latest) return session.respond(NextResponse.json({ error: "There's no such Video." }, { status: 404 }));
  await forgetIfEnded(latest);
  return session.respond(NextResponse.json(toVideoView(latest)));
}
