import { NextResponse, type NextRequest } from "next/server";
import { isFinished } from "@/lib/image-view";
import { findOwnImage, IMAGES_BUCKET, IMAGES_TABLE, imageFilePath } from "@/lib/images";
import { notSignedIn, requestSession } from "@/lib/session";

export async function DELETE(request: NextRequest, ctx: RouteContext<"/api/images/[id]">) {
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());
  const { id } = await ctx.params;
  const notFound = () => session.respond(NextResponse.json({ error: "There's no such Image." }, { status: 404 }));
  const failed = () =>
    session.respond(NextResponse.json({ error: "Couldn't delete the Image. Try again." }, { status: 500 }));

  const row = await findOwnImage(session, id);
  if (!row || !isFinished(row.status)) return notFound();

  const filePath = row.file_path;
  const ownFilePath = imageFilePath(session.user.id, row.id);
  if (filePath) {
    const files = session.supabase.storage.from(IMAGES_BUCKET);
    const removed = await files.remove([filePath]);
    const ownFileAlreadyGone = async () => filePath === ownFilePath && (await files.exists(filePath)).data === false;
    if (removed.error || (!removed.data?.length && !(await ownFileAlreadyGone()))) {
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
