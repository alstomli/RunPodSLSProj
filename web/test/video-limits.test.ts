import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { COUNTED_VIDEOS_TABLE, VIDEO_LIMITS_TABLE } from "@/lib/limits";
import { videoRefusalMessage } from "@/lib/video-view";
import { storeNewVideo, type NewVideo } from "@/lib/videos";
import { Browser, createUser, putPastJobs, serviceSupabase, supabaseAs, type PastJob, type TestUser } from "./app";
import { FakeRunpod, status } from "./fake-runpod";
import { LOCAL_SITE_LIMIT } from "./global-setup";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const USER_VIDEO_LIMIT = 3;
const IMAGE_USER_LIMIT = 20;

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("a Source Image")]);

let imageEndpoint: FakeRunpod;
let videoEndpoint: FakeRunpod;

beforeAll(async () => {
  imageEndpoint = await FakeRunpod.start(inject("runpodPort"));
  videoEndpoint = await FakeRunpod.start(inject("videoRunpodPort"));
});

afterAll(async () => {
  await imageEndpoint.close();
  await videoEndpoint.close();
});

async function signedInWithImage() {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  imageEndpoint.script({});
  const created = await browser.post("/api/jobs", { prompt: "a lighthouse at dusk" });
  expect(created.status).toBe(201);
  const image: { id: string; seed: number } = await created.json();
  imageEndpoint.script({
    statuses: [status("COMPLETED", { output: { image_base64: PNG.toString("base64"), seed: image.seed } })],
  });
  await processPendingJobs({ userId: user.id });
  const makeVideo = (prompt = "the waves roll in") => browser.post("/api/videos", { sourceImageId: image.id, prompt });
  return { user, browser, image, makeVideo };
}

function inTheLastDay(count: number, now = Date.now()): PastJob[] {
  return Array.from({ length: count }, (_, i) => ({ createdAt: new Date(now - 23 * HOUR + i * 60_000) }));
}

// Videos made earlier, finished (cancelled) so they don't block a new one; a refused one never reached Runpod.
async function putPastVideos(user: TestUser, videos: PastJob[]): Promise<string[]> {
  const rows = videos.map(({ createdAt, refused }) => ({
    id: randomUUID(),
    user_id: user.id,
    runpod_job_id: refused ? null : `video-past-${randomUUID()}`,
    status: refused ? "failed" : "cancelled",
    error: refused ? "Runpod refused it." : "Cancelled.",
    prompt: "a past Video",
    seed: 1,
    created_at: createdAt.toISOString(),
    finished_at: createdAt.toISOString(),
  }));
  const { error } = await serviceSupabase().from("videos").insert(rows);
  if (error) throw error;
  return rows.map((row) => row.id);
}

describe("the User Video limit", () => {
  it("refuses a Video past 3 in 24 hours, saying when the next one is possible, before it reaches Runpod", async () => {
    const { user, makeVideo } = await signedInWithImage();
    const videos = inTheLastDay(USER_VIDEO_LIMIT);
    await putPastVideos(user, videos);
    videoEndpoint.script({});

    const response = await makeVideo("one too many");

    expect(response.status).toBe(429);
    const body = await response.json();
    expect(body.limit).toBe("user");
    expect(body.error).toMatch(/3 Videos/);
    expect(Date.parse(body.retryAt)).toBe(videos[0].createdAt.getTime() + DAY);
    expect(videoEndpoint.requests).toHaveLength(0);
  });

  it("allows the third Video", async () => {
    const { user, makeVideo } = await signedInWithImage();
    await putPastVideos(user, inTheLastDay(USER_VIDEO_LIMIT - 1));
    videoEndpoint.script({});

    expect((await makeVideo("the last one today")).status).toBe(201);
  });

  it("doesn't count a Video Job that Runpod refused", async () => {
    const { user, makeVideo } = await signedInWithImage();
    await putPastVideos(user, inTheLastDay(USER_VIDEO_LIMIT - 1));
    videoEndpoint.script({ run: { status: 500, body: { error: "Runpod is down" } } });
    expect((await makeVideo("refused by Runpod")).status).toBe(502);
    videoEndpoint.script({});

    expect((await makeVideo("still allowed")).status).toBe(201);
  });

  it("doesn't count Videos older than 24 hours", async () => {
    const { user, makeVideo } = await signedInWithImage();
    const now = Date.now();
    await putPastVideos(user, [
      ...Array.from({ length: 3 }, () => ({ createdAt: new Date(now - DAY - 60_000) })),
      ...inTheLastDay(USER_VIDEO_LIMIT - 1, now),
    ]);
    videoEndpoint.script({});

    expect((await makeVideo("the window has moved on")).status).toBe(201);
  });

  it("still counts a Video that was deleted", async () => {
    const { user, makeVideo } = await signedInWithImage();
    const ids = await putPastVideos(user, inTheLastDay(USER_VIDEO_LIMIT));
    const deleted = await serviceSupabase().from("videos").delete().in("id", ids);
    expect(deleted.error).toBeNull();
    videoEndpoint.script({});

    expect((await makeVideo("deleting doesn't give Videos back")).status).toBe(429);
    expect(videoEndpoint.requests).toHaveLength(0);
  });

  it("is each User's own: another User's Videos don't count", async () => {
    const full = await signedInWithImage();
    await putPastVideos(full.user, inTheLastDay(USER_VIDEO_LIMIT));
    const { makeVideo } = await signedInWithImage();
    videoEndpoint.script({});

    expect((await makeVideo("my first Video")).status).toBe(201);
  });
});

describe("the remaining Video allowance", () => {
  it("says how many Videos the User has left in the 24 hours", async () => {
    const { user, browser } = await signedInWithImage();
    await putPastVideos(user, [...inTheLastDay(1), { createdAt: new Date(Date.now() - HOUR), refused: true }]);

    const { allowance } = await (await browser.get("/api/videos/current")).json();

    expect(allowance).toEqual({ userLimit: USER_VIDEO_LIMIT, left: USER_VIDEO_LIMIT - 1, limit: null, retryAt: null });
  });

  it("says which limit is reached and when the next Video becomes possible", async () => {
    const { user, browser } = await signedInWithImage();
    const videos = inTheLastDay(USER_VIDEO_LIMIT);
    await putPastVideos(user, videos);

    const { allowance } = await (await browser.get("/api/videos/current")).json();

    expect(allowance).toEqual({
      userLimit: USER_VIDEO_LIMIT,
      left: 0,
      limit: "user",
      retryAt: new Date(videos[0].createdAt.getTime() + DAY).toISOString(),
    });
  });
});

describe("Images and Videos", () => {
  it("count against their own limits: a User at the Image User limit can still make a Video", async () => {
    const { user, browser, makeVideo } = await signedInWithImage();
    await putPastJobs(user, inTheLastDay(IMAGE_USER_LIMIT - 1));
    imageEndpoint.script({});
    expect((await browser.post("/api/jobs", { prompt: "one Image too many" })).status).toBe(429);
    videoEndpoint.script({});

    expect((await makeVideo("a Video is still allowed")).status).toBe(201);
  });

  it("count against their own limits: a User at the User Video limit can still make an Image", async () => {
    const { user, browser, makeVideo } = await signedInWithImage();
    await putPastVideos(user, inTheLastDay(USER_VIDEO_LIMIT));
    videoEndpoint.script({});
    expect((await makeVideo("one Video too many")).status).toBe(429);
    imageEndpoint.script({});

    expect((await browser.post("/api/jobs", { prompt: "an Image is still allowed" })).status).toBe(201);
  });
});

const newVideo = (sourceImageId: string, prompt: string): NewVideo => ({ id: randomUUID(), sourceImageId, prompt, seed: 7 });

async function siteVideosInWindow() {
  const { data, count, error } = await serviceSupabase()
    .from(COUNTED_VIDEOS_TABLE)
    .select("created_at", { count: "exact" })
    .eq("refused", false)
    .gt("created_at", new Date(Date.now() - DAY).toISOString())
    .order("created_at")
    .limit(1);
  if (error) throw error;
  return { count: count ?? 0, oldest: data[0] ? new Date(data[0].created_at) : null };
}

describe("the Site Video limit", () => {
  it("refuses the next Video from any User once all Users together have reached it, saying when to try again", async () => {
    const [first, second] = await Promise.all([signedInWithImage(), signedInWithImage()]);
    await putPastVideos(first.user, inTheLastDay(1));
    const { count, oldest } = await siteVideosInWindow();
    const limits = { userLimit: USER_VIDEO_LIMIT, siteLimit: count + 1 };
    const secondSession = await supabaseAs(second.user);

    const allowed = await storeNewVideo(await supabaseAs(first.user), newVideo(first.image.id, "the site's last one today"), limits);
    const refused = await storeNewVideo(secondSession, newVideo(second.image.id, "one too many for the site"), limits);

    expect(allowed).toMatchObject({ allowed: true, video: { status: "pending", user_id: first.user.id } });
    expect(refused).toEqual({
      allowed: false,
      reason: "limit",
      limit: "site",
      retryAt: new Date(oldest!.getTime() + DAY).toISOString(),
    });
    expect((await secondSession.from("videos").select("id")).data, "no Video row is left behind").toEqual([]);
  });

  it("names the site in its message, apart from the User Video limit", () => {
    const limits = { userLimit: 3, siteLimit: 30 };
    expect(videoRefusalMessage("site", limits)).toMatch(/site has reached its limit of Videos/i);
    expect(videoRefusalMessage("user", limits)).toMatch(/User Video limit of 3 Videos/);
  });
});

describe("a User's own Supabase session", () => {
  it("can't raise its own Video limits by calling the check itself, nor see or change the limits and the count", async () => {
    const { user, image } = await signedInWithImage();
    await putPastVideos(user, inTheLastDay(USER_VIDEO_LIMIT));
    const own = await supabaseAs(user);
    const raised = { userLimit: 2 * LOCAL_SITE_LIMIT, siteLimit: 2 * LOCAL_SITE_LIMIT };

    expect(await storeNewVideo(own, newVideo(image.id, "a bigger limit, please"), raised)).toMatchObject({
      allowed: false,
      limit: "user",
    });
    expect((await own.from(VIDEO_LIMITS_TABLE).select()).data ?? []).toEqual([]);
    expect((await own.from(VIDEO_LIMITS_TABLE).upsert({ singleton: true, user_limit: 100, site_limit: 100 })).error).toBeTruthy();
    expect((await own.from(COUNTED_VIDEOS_TABLE).select()).data ?? []).toEqual([]);
    expect((await own.from(COUNTED_VIDEOS_TABLE).delete().eq("user_id", user.id)).error).toBeTruthy();
  });
});

describe("the Job follower", () => {
  it("prunes the records of counted Videos once they have left the 24-hour window", async () => {
    const { user } = await signedInWithImage();
    const [, recent] = await putPastVideos(user, [{ createdAt: new Date(Date.now() - DAY - 60_000) }, ...inTheLastDay(1)]);

    await processPendingJobs({ userId: user.id });

    const { data, error } = await serviceSupabase().from(COUNTED_VIDEOS_TABLE).select("video_id").eq("user_id", user.id);
    expect(error).toBeNull();
    expect(data!.map((row) => row.video_id)).toEqual([recent]);
  });
});
