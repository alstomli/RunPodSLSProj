import { NextResponse, type NextRequest } from "next/server";
import { notSignedIn, requestSession } from "@/lib/session";
import { findOwnVideo, forgetIfEnded, toVideoView, videosOff, videosOn } from "@/lib/videos";

export async function GET(request: NextRequest, ctx: RouteContext<"/api/videos/[id]">) {
  if (!videosOn()) return videosOff();
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());

  const row = await findOwnVideo(session, (await ctx.params).id);
  if (!row) return session.respond(NextResponse.json({ error: "There's no such Video." }, { status: 404 }));
  await forgetIfEnded(row);
  return session.respond(NextResponse.json(toVideoView(row)));
}
