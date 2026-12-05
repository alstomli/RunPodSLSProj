import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { IMAGES_BUCKET, IMAGES_TABLE, imageFilePath } from "@/lib/images";
import { Browser, createUser, serviceSupabase, supabaseAs, type TestUser } from "./app";
import { FakeRunpod, status } from "./fake-runpod";

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("an Image to delete")]);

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

async function startJob(browser: Browser, prompt: string) {
  runpod.script({});
  const response = await browser.post("/api/jobs", { prompt });
  expect(response.status).toBe(201);
  const job: { id: string; seed: number } = await response.json();
  return job;
}

async function makeImage(user: TestUser, browser: Browser, prompt: string) {
  const job = await startJob(browser, prompt);
  runpod.script({ statuses: [status("COMPLETED", { output: { image_base64: PNG.toString("base64"), seed: job.seed } })] });
  await processPendingJobs({ userId: user.id });
  expect((await browser.get(`/api/images/${job.id}/file`)).status).toBe(200);
  return job;
}

async function galleryIds(browser: Browser) {
  const { images } = await (await browser.get("/api/images")).json();
  return images.map((image: { id: string }) => image.id);
}

describe("deleting an Image", () => {
  it("removes a finished Image from the Gallery and its file for good", async () => {
    const { user, browser } = await signedIn();
    const kept = await makeImage(user, browser, "a lighthouse to keep");
    const image = await makeImage(user, browser, "a fox to delete");

    const response = await browser.request("DELETE", `/api/images/${image.id}`);

    expect(response.status).toBe(204);
    expect(await galleryIds(browser)).toEqual([kept.id]);
    expect((await browser.get(`/api/images/${image.id}/file`)).status).toBe(404);
    expect((await browser.get(`/api/images/${kept.id}/file`)).status).toBe(200);
  });

  it("removes a failed or a cancelled Job from the Gallery too", async () => {
    for (const final of ["FAILED", "CANCELLED"]) {
      const { user, browser } = await signedIn();
      const job = await startJob(browser, `a Job that ended ${final}`);
      runpod.script({ statuses: [status(final, { error: "it ended" })] });
      await processPendingJobs({ userId: user.id });
      expect((await (await browser.get(`/api/jobs/${job.id}`)).json()).status).toBe(final.toLowerCase());

      expect((await browser.request("DELETE", `/api/images/${job.id}`)).status, final).toBe(204);
      expect(await galleryIds(browser), final).toEqual([]);
    }
  });

  it("is a 404 for an unfinished Job (pending, in queue, in progress), which stays as it was", async () => {
    for (const reached of [null, "IN_QUEUE", "IN_PROGRESS"]) {
      const { user, browser } = await signedIn();
      const job = await startJob(browser, "an unfinished Job");
      if (reached) {
        runpod.script({ statuses: [status(reached)] });
        await processPendingJobs({ userId: user.id });
      }
      const before = await (await browser.get(`/api/jobs/${job.id}`)).json();
      expect(before.status).toBe(reached?.toLowerCase() ?? "pending");

      const response = await browser.request("DELETE", `/api/images/${job.id}`);

      expect(response.status, before.status).toBe(404);
      expect(await (await browser.get(`/api/jobs/${job.id}`)).json()).toMatchObject({ id: job.id, status: before.status });
      expect(await galleryIds(browser)).toEqual([job.id]);
    }
  });

  it("is a 404 for another User's Image, which stays theirs", async () => {
    const a = await signedIn();
    const image = await makeImage(a.user, a.browser, "A's Image");
    const b = await signedIn();

    const response = await b.browser.request("DELETE", `/api/images/${image.id}`);

    expect(response.status).toBe(404);
    expect(await galleryIds(a.browser)).toEqual([image.id]);
    expect((await a.browser.get(`/api/images/${image.id}/file`)).status).toBe(200);
  });

  it("is a 404 for an unknown id, or one that isn't an id at all", async () => {
    const { user, browser } = await signedIn();
    const image = await makeImage(user, browser, "an Image that stays");

    for (const id of [randomUUID(), "not-an-id"]) {
      expect((await browser.request("DELETE", `/api/images/${id}`)).status, id).toBe(404);
    }
    expect(await galleryIds(browser)).toEqual([image.id]);
  });

  it("keeps the Image when its file can't be removed, so no file is left behind without a row", async () => {
    const a = await signedIn();
    const aImage = await makeImage(a.user, a.browser, "A's Image");
    const b = await signedIn();
    const bImage = await makeImage(b.user, b.browser, "B's Image, pointing at A's file");
    const moved = await serviceSupabase()
      .from(IMAGES_TABLE)
      .update({ file_path: imageFilePath(a.user.id, aImage.id) })
      .eq("id", bImage.id);
    if (moved.error) throw moved.error;

    const response = await b.browser.request("DELETE", `/api/images/${bImage.id}`);

    expect(response.status).toBe(500);
    expect(await galleryIds(b.browser), "the row stays").toEqual([bImage.id]);
    expect((await a.browser.get(`/api/images/${aImage.id}/file`)).status).toBe(200);
    await serviceSupabase().storage.from(IMAGES_BUCKET).remove([imageFilePath(b.user.id, bImage.id)]);
  });

  it("finishes a delete whose file went but whose row stayed, when the User tries again", async () => {
    const { user, browser } = await signedIn();
    const image = await makeImage(user, browser, "a fox whose file went first");
    const removed = await serviceSupabase().storage.from(IMAGES_BUCKET).remove([imageFilePath(user.id, image.id)]);
    if (removed.error) throw removed.error;

    const response = await browser.request("DELETE", `/api/images/${image.id}`);

    expect(response.status, "a file of the User's own that is already gone doesn't block the delete").toBe(204);
    expect(await galleryIds(browser)).toEqual([]);
  });

  it("is a 404 the second time", async () => {
    const { user, browser } = await signedIn();
    const image = await makeImage(user, browser, "deleted twice");
    expect((await browser.request("DELETE", `/api/images/${image.id}`)).status).toBe(204);

    expect((await browser.request("DELETE", `/api/images/${image.id}`)).status).toBe(404);
  });
});

describe("a User's own Supabase session", () => {
  it("can't delete another User's Image row or file", async () => {
    const a = await signedIn();
    const image = await makeImage(a.user, a.browser, "A's Image");
    const b = await signedIn();
    const asB = await supabaseAs(b.user);

    const row = await asB.from(IMAGES_TABLE).delete().eq("id", image.id).select();
    const file = await asB.storage.from(IMAGES_BUCKET).remove([`${a.user.id}/${image.id}.png`]);

    expect(row.data ?? []).toEqual([]);
    expect(file.data ?? []).toEqual([]);
    expect(await galleryIds(a.browser)).toEqual([image.id]);
    expect((await a.browser.get(`/api/images/${image.id}/file`)).status).toBe(200);
  });

  it("can't delete an unfinished row of its own", async () => {
    const { user, browser } = await signedIn();
    const job = await startJob(browser, "still running");
    runpod.script({ statuses: [status("IN_PROGRESS")] });
    await processPendingJobs({ userId: user.id });
    const own = await supabaseAs(user);

    const row = await own.from(IMAGES_TABLE).delete().eq("id", job.id).select();

    expect(row.data ?? []).toEqual([]);
    expect(await galleryIds(browser)).toEqual([job.id]);
  });

  it("can delete its own finished row and file, as the route does", async () => {
    const { user, browser } = await signedIn();
    const image = await makeImage(user, browser, "mine to delete");
    const own = await supabaseAs(user);

    const file = await own.storage.from(IMAGES_BUCKET).remove([`${user.id}/${image.id}.png`]);
    const row = await own.from(IMAGES_TABLE).delete().eq("id", image.id).select("id");

    expect(file.data?.map((f) => f.name)).toEqual([`${user.id}/${image.id}.png`]);
    expect(row.data).toEqual([{ id: image.id }]);
    expect(await galleryIds(browser)).toEqual([]);
  });
});
