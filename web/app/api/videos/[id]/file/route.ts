import { NextResponse, type NextRequest } from "next/server";
import { config } from "@/lib/config";
import { downloadFileName } from "@/lib/download-name";
import { notSignedIn, requestSession } from "@/lib/session";
import { errorMessage } from "@/lib/utils/unknown";
import { findOwnVideo, VIDEOS_BUCKET, videosOff, videosOn } from "@/lib/videos";

const PASSED_ON_FROM_STORAGE = ["Content-Length", "Content-Range"] as const;

export async function GET(request: NextRequest, ctx: RouteContext<"/api/videos/[id]/file">) {
  if (!videosOn()) return videosOff();
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());
  const { id } = await ctx.params;
  const notFound = () => session.respond(NextResponse.json({ error: "There's no such Video." }, { status: 404 }));

  const row = await findOwnVideo(session, id);
  if (!row || row.status !== "completed" || !row.file_path) return notFound();

  // Read as the signed-in User, so the Storage policy decides (ADR 0002). Storage answers Range itself,
  // so seeking never reads the whole file (ADR 0012).
  const { data } = await session.supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) return session.respond(notSignedIn());
  const { supabaseUrl, supabaseAnonKey } = config();
  const range = request.headers.get("range");
  let stored: Response;
  try {
    stored = await fetch(`${supabaseUrl}/storage/v1/object/${VIDEOS_BUCKET}/${row.file_path}`, {
      headers: { Authorization: `Bearer ${token}`, apikey: supabaseAnonKey, ...(range ? { Range: range } : {}) },
      cache: "no-store",
    });
  } catch (error) {
    console.error(`Couldn't read the MP4 of Video ${id}: ${errorMessage(error)}`);
    return notFound();
  }
  if (stored.status === 416) {
    await stored.body?.cancel();
    return session.respond(new NextResponse(null, { status: 416, headers: { "Content-Range": stored.headers.get("content-range") ?? "" } }));
  }
  if (!(stored.status === 200 || stored.status === 206) || !stored.body) {
    console.error(`Couldn't read the MP4 of Video ${id}: Storage answered ${stored.status}`);
    await stored.body?.cancel();
    return notFound();
  }

  const headers: Record<string, string> = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
  };
  for (const name of PASSED_ON_FROM_STORAGE) {
    const value = stored.headers.get(name);
    if (value) headers[name] = value;
  }
  if (request.nextUrl.searchParams.has("download")) {
    headers["Content-Disposition"] = `attachment; filename="${downloadFileName(row.prompt, Number(row.seed), "video")}"`;
  }
  return session.respond(new NextResponse(stored.body, { status: stored.status, headers }));
}
