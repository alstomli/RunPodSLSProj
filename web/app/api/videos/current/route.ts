import { NextResponse, type NextRequest } from "next/server";
import { config } from "@/lib/config";
import { UNFINISHED_STATUSES } from "@/lib/image-view";
import { notSignedIn, requestSession } from "@/lib/session";
import { errorMessage } from "@/lib/utils/unknown";
import type { CurrentVideos } from "@/lib/video-view";
import {
  ENDED_STATUSES,
  forgetIfEnded,
  toVideoView,
  videoAllowance,
  VIDEOS_TABLE,
  videosOff,
  videosOn,
  type VideoRow,
} from "@/lib/videos";

export async function GET(request: NextRequest) {
  if (!videosOn()) return videosOff();
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());

  const newest = async (statuses: readonly string[]) => {
    const { data, error } = await session.supabase
      .from(VIDEOS_TABLE)
      .select()
      .in("status", statuses)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle<VideoRow>();
    if (error) throw new Error(`Couldn't find the current Video: ${error.message}`);
    return data;
  };
  try {
    const [unfinished, completed, ended, allowance] = await Promise.all([
      newest(UNFINISHED_STATUSES),
      newest(["completed"]),
      newest(ENDED_STATUSES),
      videoAllowance(session.supabase, config().videoLimits),
    ]);
    const now = Date.now();
    const body: CurrentVideos = {
      unfinished: unfinished ? toVideoView(unfinished, now) : null,
      completed: completed ? toVideoView(completed, now) : null,
      ended: ended ? toVideoView(ended, now) : null,
      allowance,
    };
    if (ended) await forgetIfEnded(ended);
    return session.respond(NextResponse.json(body));
  } catch (error) {
    console.error(errorMessage(error));
    return session.respond(NextResponse.json({ error: "Couldn't load your Video." }, { status: 500 }));
  }
}
