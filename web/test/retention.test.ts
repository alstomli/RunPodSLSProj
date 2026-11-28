import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { Browser, createUser, putPastJobs, serviceSupabase, type TestUser } from "./app";
import { FakeRunpod, status } from "./fake-runpod";

// Every follower call here passes `userId`: the stack is shared, and moving `now` forward without it
// would delete other worktrees' Images.

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("retention image")]);

let runpod: FakeRunpod;

beforeAll(async () => {
  runpod = await FakeRunpod.start(inject("runpodPort"));
});

afterAll(async () => {
  await runpod.close();
});

async function signedIn() {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  return { user, browser };
}

/** Makes a finished Image with a file, over HTTP and the follower, the way a User does. */
async function finishedImage(user: TestUser, browser: Browser): Promise<string> {
  runpod.script({});
  const response = await browser.post("/api/jobs", { prompt: "an Image to keep for a week" });
  expect(response.status).toBe(201);
  const { id, seed } = await response.json();
  runpod.script({ statuses: [status("COMPLETED", { output: { image_base64: PNG.toString("base64"), seed } })] });
  await processPendingJobs({ userId: user.id });
  expect((await (await browser.get(`/api/jobs/${id}`)).json()).status).toBe("completed");
  return id;
}

async function galleryIds(browser: Browser): Promise<string[]> {
  const { images } = await (await browser.get("/api/images")).json();
  return images.map((image: { id: string }) => image.id).sort();
}

async function moveCreatedAt(id: string, by: number) {
  const service = serviceSupabase();
  const { data, error } = await service.from("images").select("created_at").eq("id", id).single();
  if (error) throw error;
  const moved = new Date(Date.parse(data.created_at) + by).toISOString();
  const update = await service.from("images").update({ created_at: moved }).eq("id", id);
  if (update.error) throw update.error;
}

describe("the 7-day clean-up", () => {
  it("deletes a User's finished Images and their files 7 days on, and keeps younger ones and other Users'", async () => {
    const { user, browser } = await signedIn();
    const old = [await finishedImage(user, browser), await finishedImage(user, browser)];
    const young = await finishedImage(user, browser);
    await moveCreatedAt(young, 2 * DAY);
    const [oldFailed] = await putPastJobs(user, [{ createdAt: new Date() }]);
    const other = await signedIn();
    const othersOld = await finishedImage(other.user, other.browser);

    await processPendingJobs({ userId: user.id, now: Date.now() + 8 * DAY });

    expect(await galleryIds(browser)).toEqual([young]);
    for (const id of [...old, oldFailed]) {
      expect((await browser.get(`/api/jobs/${id}`)).status).toBe(404);
    }
    for (const id of old) {
      expect((await browser.get(`/api/images/${id}/file`)).status).toBe(404);
    }
    const youngFile = await browser.get(`/api/images/${young}/file`);
    expect(youngFile.status).toBe(200);
    expect(Buffer.from(await youngFile.arrayBuffer())).toEqual(PNG);
    expect(await galleryIds(other.browser)).toEqual([othersOld]);
    expect((await other.browser.get(`/api/images/${othersOld}/file`)).status).toBe(200);
  });

  it("never deletes an unfinished Job", async () => {
    const { user, browser } = await signedIn();
    runpod.script({});
    const response = await browser.post("/api/jobs", { prompt: "a slow Job" });
    const { id } = await response.json();
    runpod.script({ statuses: [status("IN_QUEUE")] });

    await processPendingJobs({ userId: user.id, now: Date.now() + 8 * DAY });

    expect(await galleryIds(browser)).toEqual([id]);
    expect((await (await browser.get(`/api/jobs/${id}`)).json()).status).toBe("in_queue");
  });

  it("removes a row whose file has already gone", async () => {
    const { user, browser } = await signedIn();
    const id = await finishedImage(user, browser);
    const removed = await serviceSupabase().storage.from("images").remove([`${user.id}/${id}.png`]);
    if (removed.error) throw removed.error;

    await processPendingJobs({ userId: user.id, now: Date.now() + 8 * DAY });

    expect(await galleryIds(browser)).toEqual([]);
  });

  it("leaves the Jobs still inside the 24-hour window counting against the User limit", async () => {
    const { user, browser } = await signedIn();
    await putPastJobs(
      user,
      Array.from({ length: 20 }, (_, i) => ({ createdAt: new Date(Date.now() - 23 * HOUR + i * 60_000) })),
    );

    await processPendingJobs({ userId: user.id, now: Date.now() + 8 * DAY });

    expect(await galleryIds(browser), "the old Images are gone").toEqual([]);
    runpod.script({});
    const response = await browser.post("/api/jobs", { prompt: "one too many" });
    expect(response.status).toBe(429);
    expect(runpod.requests).toHaveLength(0);
  });

  it("measures the 24-hour window on the database's clock, even when the server's clock runs ahead", async () => {
    const { user, browser } = await signedIn();
    await putPastJobs(
      user,
      Array.from({ length: 20 }, (_, i) => ({ createdAt: new Date(Date.now() - 23 * HOUR + i * 60_000) })),
    );
    const serverClockAhead = Date.now() + 2 * HOUR;
    const clock = vi.spyOn(Date, "now").mockReturnValue(serverClockAhead);
    try {
      await processPendingJobs({ userId: user.id });
    } finally {
      clock.mockRestore();
    }

    runpod.script({});
    const response = await browser.post("/api/jobs", { prompt: "one too many" });
    expect(response.status, "the Jobs made 23 hours ago still count").toBe(429);
  });
});

describe("the main page", () => {
  it('says "Images are deleted after 7 days." above the Gallery\'s Images', async () => {
    const { browser } = await signedIn();

    const html = await (await browser.get("/")).text();

    const heading = html.indexOf('id="gallery-heading"');
    const notice = html.indexOf("Images are deleted after 7 days.");
    const sectionEnd = html.indexOf("</section>", heading);
    expect(heading).toBeGreaterThan(-1);
    expect(notice).toBeGreaterThan(heading);
    expect(notice).toBeLessThan(sectionEnd);
  });
});
