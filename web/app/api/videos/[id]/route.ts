import { NextResponse, type NextRequest } from "next/server";
import { isFinished } from "@/lib/image-view";
import { notSignedIn, requestSession } from "@/lib/session";
import { findOwnVideo, forgetIfEnded, toVideoView, VIDEOS_BUCKET, VIDEOS_TABLE, videosOff, videosOn } from "@/lib/videos";

export async function GET(request: NextRequest, ctx: RouteContext<"/api/videos/[id]">) {
  if (!videosOn()) return videosOff();
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());

  const row = await findOwnVideo(session, (await ctx.params).id);
  if (!row) return session.respond(NextResponse.json({ error: "There's no such Video." }, { status: 404 }));
  await forgetIfEnded(row);
  return session.respond(NextResponse.json(toVideoView(row)));
}

// Deletes the User's own finished Video as the User (ADR 0001), file first, then row (ADR 0003), so a failure
// part-way leaves at most a row without a file, never a file that no row points to.
export async function DELETE(request: NextRequest, ctx: RouteContext<"/api/videos/[id]">) {
  if (!videosOn()) return videosOff();
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());
  const { id } = await ctx.params;
  const notFound = () => session.respond(NextResponse.json({ error: "There's no such Video." }, { status: 404 }));
  const failed = () =>
    session.respond(NextResponse.json({ error: "Couldn't delete the Video. Try again." }, { status: 500 }));

  const row = await findOwnVideo(session, id);
  if (!row || !isFinished(row.status)) return notFound();

  const filePath = row.file_path;
  if (filePath) {
    const files = session.supabase.storage.from(VIDEOS_BUCKET);
    const removed = await files.remove([filePath]);
    const alreadyGone = async () => (await files.exists(filePath)).data === false;
    if (removed.error || (!removed.data?.length && !(await alreadyGone()))) {
      console.error(`Couldn't delete the file of Video ${id}: ${removed.error?.message ?? "nothing was removed"}`);
      return failed();
    }
  }
  const deleted = await session.supabase.from(VIDEOS_TABLE).delete().eq("id", id).select("id");
  if (deleted.error) {
    console.error(`Couldn't delete Video ${id}: ${deleted.error.message}`);
    return failed();
  }
  if (!deleted.data?.length) return notFound();
  return session.respond(new NextResponse(null, { status: 204 }));
}
