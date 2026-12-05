import { connection, NextResponse, type NextRequest } from "next/server";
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

const ENDED_VIDEOS_FORGOTTEN_PER_REQUEST = 10;

function isNewer(row: VideoRow, than: VideoRow) {
  return Date.parse(row.created_at) > Date.parse(than.created_at);
}

export async function GET(request: NextRequest) {
  await connection();
  if (!videosOn()) return videosOff();
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());

  const newestFirst = async (statuses: readonly string[], limit: number) => {
    const { data, error } = await session.supabase
      .from(VIDEOS_TABLE)
      .select()
      .in("status", statuses)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit)
      .overrideTypes<VideoRow[], { merge: false }>();
    if (error) throw new Error(`Couldn't find the current Video: ${error.message}`);
    return data;
  };
  const newest = async (statuses: readonly string[]) => (await newestFirst(statuses, 1)).at(0) ?? null;
  try {
    const [unfinished, completed, endedRows, allowance] = await Promise.all([
      newest(UNFINISHED_STATUSES),
      newest(["completed"]),
      newestFirst(ENDED_STATUSES, ENDED_VIDEOS_FORGOTTEN_PER_REQUEST),
      videoAllowance(session.supabase, config().videoLimits),
    ]);
    const newestEnded = endedRows.at(0);
    const ended = newestEnded && (!completed || isNewer(newestEnded, completed)) ? newestEnded : null;
    const now = Date.now();
    const body: CurrentVideos = {
      unfinished: unfinished ? toVideoView(unfinished, now) : null,
      completed: completed ? toVideoView(completed, now) : null,
      ended: ended ? toVideoView(ended, now) : null,
      allowance,
    };
    for (const row of endedRows) await forgetIfEnded(row);
    return session.respond(NextResponse.json(body));
  } catch (error) {
    console.error(errorMessage(error));
    return session.respond(NextResponse.json({ error: "Couldn't load your Video." }, { status: 500 }));
  }
}
