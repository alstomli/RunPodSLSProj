import { NextResponse, type NextRequest } from "next/server";
import { UNFINISHED_STATUSES } from "@/lib/image-view";
import { notSignedIn, requestSession } from "@/lib/session";
import type { CurrentVideos } from "@/lib/video-view";
import { ENDED_STATUSES, forgetIfEnded, toVideoView, VIDEOS_TABLE, videosOff, videosOn, type VideoRow } from "@/lib/videos";

export async function GET(request: NextRequest) {
  if (!videosOn()) return videosOff();
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());

  const newest = (statuses: readonly string[]) =>
    session.supabase
      .from(VIDEOS_TABLE)
      .select()
      .in("status", statuses)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle<VideoRow>();
  const [unfinished, completed, ended] = await Promise.all([
    newest(UNFINISHED_STATUSES),
    newest(["completed"]),
    newest(ENDED_STATUSES),
  ]);
  const error = unfinished.error ?? completed.error ?? ended.error;
  if (error) {
    console.error(`Couldn't find the current Video: ${error.message}`);
    return session.respond(NextResponse.json({ error: "Couldn't load your Video." }, { status: 500 }));
  }
  const now = Date.now();
  const body: CurrentVideos = {
    unfinished: unfinished.data ? toVideoView(unfinished.data, now) : null,
    completed: completed.data ? toVideoView(completed.data, now) : null,
    ended: ended.data ? toVideoView(ended.data, now) : null,
  };
  if (ended.data) await forgetIfEnded(ended.data);
  return session.respond(NextResponse.json(body));
}
