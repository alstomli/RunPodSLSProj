import { NextResponse, type NextRequest } from "next/server";
import { isFinished } from "@/lib/image-view";
import { findOwnImage, IMAGES_BUCKET, IMAGES_TABLE } from "@/lib/images";
import { notSignedIn, requestSession } from "@/lib/session";

/**
 * Deletes one of the signed-in User's finished Images: its file first, then its row, so a failure part-way
 * leaves at most a row whose file has gone (the 7-day clean-up removes it), never an orphaned file.
 * Unfinished Jobs answer 404, like other Users' Images: Cancel is for those.
 */
export async function DELETE(request: NextRequest, ctx: RouteContext<"/api/images/[id]">) {
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());
  const { id } = await ctx.params;
  const notFound = () => session.respond(NextResponse.json({ error: "There's no such Image." }, { status: 404 }));
  const failed = () =>
    session.respond(NextResponse.json({ error: "Couldn't delete the Image. Try again." }, { status: 500 }));

  const row = await findOwnImage(session, id);
  if (!row || !isFinished(row.status)) return notFound();

  if (row.file_path) {
    const removed = await session.supabase.storage.from(IMAGES_BUCKET).remove([row.file_path]);
    if (removed.error || !removed.data?.length) {
      console.error(`Couldn't delete the file of Image ${id}: ${removed.error?.message ?? "nothing was removed"}`);
      return failed();
    }
  }
  const deleted = await session.supabase.from(IMAGES_TABLE).delete().eq("id", id).select("id");
  if (deleted.error) {
    console.error(`Couldn't delete Image ${id}: ${deleted.error.message}`);
    return failed();
  }
  if (!deleted.data?.length) return notFound();
  return session.respond(new NextResponse(null, { status: 204 }));
}
