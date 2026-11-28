import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { IMAGES_TABLE } from "@/lib/images";
import { COUNTED_JOBS_TABLE, JOB_LIMITS_TABLE, refusalMessage, storeJobWithinLimits, type NewJob } from "@/lib/limits";
import { Browser, createUser, putPastJobs, serviceSupabase, supabaseAs, type PastJob } from "./app";
import { FakeRunpod } from "./fake-runpod";
import { LOCAL_SITE_LIMIT } from "./global-setup";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const USER_LIMIT = 20;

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

/** `count` Jobs spread over the last 23 hours, oldest first. */
function recentJobs(count: number, now = Date.now()): PastJob[] {
  return Array.from({ length: count }, (_, i) => ({ createdAt: new Date(now - 23 * HOUR + i * 60_000) }));
}

async function galleryIds(browser: Browser) {
  const { images } = await (await browser.get("/api/images")).json();
  return images.map((image: { id: string }) => image.id).sort();
}

describe("the User limit", () => {
  it("refuses a Job past 20 in 24 hours, saying when to try again, before it reaches Runpod", async () => {
    const { user, browser } = await signedIn();
    const jobs = recentJobs(USER_LIMIT);
    await putPastJobs(user, jobs);
    const before = await galleryIds(browser);
    runpod.script({});

    const response = await browser.post("/api/jobs", { prompt: "one too many" });

    expect(response.status).toBe(429);
    const body = await response.json();
    expect(body.limit).toBe("user");
    expect(body.error).toMatch(/20 Jobs/);
    expect(Date.parse(body.retryAt)).toBe(jobs[0].createdAt.getTime() + DAY);
    expect(runpod.requests).toHaveLength(0);
    expect(await galleryIds(browser), "no Image row is left behind").toEqual(before);
  });

  it("allows the 20th Job", async () => {
    const { user, browser } = await signedIn();
    await putPastJobs(user, recentJobs(USER_LIMIT - 1));
    runpod.script({});

    expect((await browser.post("/api/jobs", { prompt: "the last one today" })).status).toBe(201);
    expect((await browser.post("/api/jobs", { prompt: "one too many" })).status).toBe(429);
  });

  it("doesn't count Jobs that Runpod refused", async () => {
    const { user, browser } = await signedIn();
    await putPastJobs(user, [...recentJobs(USER_LIMIT - 1), { createdAt: new Date(Date.now() - HOUR), refused: true }]);
    runpod.script({ run: { status: 500, body: { error: "Runpod is down" } } });
    expect((await browser.post("/api/jobs", { prompt: "refused by Runpod" })).status).toBe(502);
    runpod.script({});

    expect((await browser.post("/api/jobs", { prompt: "still allowed" })).status).toBe(201);
  });

  it("doesn't count Jobs older than 24 hours", async () => {
    const { user, browser } = await signedIn();
    const now = Date.now();
    await putPastJobs(user, [
      ...Array.from({ length: 5 }, () => ({ createdAt: new Date(now - DAY - 60_000) })),
      ...recentJobs(USER_LIMIT - 1, now),
    ]);
    runpod.script({});

    expect((await browser.post("/api/jobs", { prompt: "the window has moved on" })).status).toBe(201);
  });

  it("still counts a Job whose Image was deleted", async () => {
    const { user, browser } = await signedIn();
    const ids = await putPastJobs(user, recentJobs(USER_LIMIT));
    const deleted = await serviceSupabase().from("images").delete().in("id", ids.slice(0, 3));
    expect(deleted.error).toBeNull();
    expect(await galleryIds(browser)).toHaveLength(USER_LIMIT - 3);
    runpod.script({});

    expect((await browser.post("/api/jobs", { prompt: "deleting doesn't give Jobs back" })).status).toBe(429);
    expect(runpod.requests).toHaveLength(0);
  });

  it("is each User's own: another User's Jobs don't count", async () => {
    const full = await signedIn();
    await putPastJobs(full.user, recentJobs(USER_LIMIT));
    const { browser } = await signedIn();
    runpod.script({});

    expect((await browser.post("/api/jobs", { prompt: "my first Job" })).status).toBe(201);
  });
});

const newJob = (prompt: string): NewJob => ({ id: randomUUID(), prompt, width: 1024, height: 1024, steps: 28, guidance: 3.5, seed: 7 });

describe("the limit check", () => {
  it("allows exactly one of several Jobs started at once by a User with one Job left", async () => {
    const user = await createUser();
    await putPastJobs(user, recentJobs(USER_LIMIT - 1));
    const sessions = await Promise.all(Array.from({ length: 6 }, () => supabaseAs(user)));

    const results = await Promise.all(
      sessions.map((supabase, i) => storeJobWithinLimits(supabase, newJob(`at once ${i}`), { userLimit: USER_LIMIT, siteLimit: 1_000_000 })),
    );

    const allowed = results.filter((result) => result.allowed);
    expect(allowed).toHaveLength(1);
    expect(allowed[0]).toMatchObject({ job: { status: "pending", user_id: user.id, runpod_job_id: null } });
    expect(results.filter((result) => !result.allowed && result.limit === "user")).toHaveLength(5);
  });

  it("says when the oldest counted Job leaves the window", async () => {
    const user = await createUser();
    const jobs = recentJobs(3);
    await putPastJobs(user, jobs);

    const result = await storeJobWithinLimits(await supabaseAs(user), newJob("past a limit of 3"), { userLimit: 3, siteLimit: 1_000_000 });

    expect(result).toEqual({ allowed: false, limit: "user", retryAt: new Date(jobs[0].createdAt.getTime() + DAY).toISOString() });
  });
});

/** The Jobs from all Users counted against the Site limit right now, and the oldest one's creation time. */
async function siteJobsInWindow() {
  const { data, count, error } = await serviceSupabase()
    .from(COUNTED_JOBS_TABLE)
    .select("created_at", { count: "exact" })
    .eq("refused", false)
    .gt("created_at", new Date(Date.now() - DAY).toISOString())
    .order("created_at")
    .limit(1);
  if (error) throw error;
  return { count: count ?? 0, oldest: data[0] ? new Date(data[0].created_at) : null };
}

describe("the Site limit", () => {
  it("refuses the next Job from any User once all Users together have reached it, saying when to try again", async () => {
    const [first, second] = await Promise.all([createUser(), createUser()]);
    await putPastJobs(first, recentJobs(1));
    const { count, oldest } = await siteJobsInWindow();
    const limits = { userLimit: USER_LIMIT, siteLimit: count + 1 };
    const secondSession = await supabaseAs(second);

    const allowed = await storeJobWithinLimits(await supabaseAs(first), newJob("the site's last one today"), limits);
    const refused = await storeJobWithinLimits(secondSession, newJob("one too many for the site"), limits);

    expect(allowed).toMatchObject({ allowed: true, job: { status: "pending", user_id: first.id } });
    expect(refused).toEqual({ allowed: false, limit: "site", retryAt: new Date(oldest!.getTime() + DAY).toISOString() });
    expect((await secondSession.from("images").select("id")).data, "no Image row is left behind").toEqual([]);
  });

  it("names the site in its message, apart from the User limit", () => {
    const limits = { userLimit: 20, siteLimit: 200 };
    expect(refusalMessage("site", limits)).toMatch(/site has reached its limit/i);
    expect(refusalMessage("user", limits)).toMatch(/User limit of 20 Jobs/);
  });
});

describe("a User's own Supabase session", () => {
  it("can't go around the User limit by storing Image rows itself", async () => {
    const user = await createUser();
    const own = await supabaseAs(user);
    const row = { user_id: user.id, status: "pending", prompt: "by hand", width: 1024, height: 1024, steps: 28, guidance: 3.5, seed: 1 };

    const insert = await own.from("images").insert(row);

    expect(insert.error).toBeTruthy();
    expect((await own.from("images").select("id")).data).toEqual([]);
  });

  it("can't make its own pending Job stop counting by marking it refused", async () => {
    const user = await createUser();
    await putPastJobs(user, recentJobs(USER_LIMIT - 1));
    const own = await supabaseAs(user);
    const limits = { userLimit: USER_LIMIT, siteLimit: LOCAL_SITE_LIMIT };
    const stored = await storeJobWithinLimits(own, newJob("the last one today"), limits);
    if (!stored.allowed) throw new Error("the last Job of the day was refused");

    await own
      .from(IMAGES_TABLE)
      .update({ status: "failed", error: "Runpod refused it.", finished_at: new Date().toISOString() })
      .eq("id", stored.job.id);

    expect(await storeJobWithinLimits(own, newJob("one too many"), limits)).toMatchObject({ allowed: false, limit: "user" });
  });

  it("can't raise its own limit by calling the limit check itself, nor see or change the limits and the count", async () => {
    const user = await createUser();
    await putPastJobs(user, recentJobs(USER_LIMIT));
    const own = await supabaseAs(user);

    const raised = await storeJobWithinLimits(own, newJob("a bigger limit, please"), { userLimit: 1_000_000, siteLimit: 1_000_000 });

    expect(raised).toMatchObject({ allowed: false, limit: "user" });
    expect((await own.from(JOB_LIMITS_TABLE).select()).data ?? []).toEqual([]);
    expect((await own.from(JOB_LIMITS_TABLE).upsert({ singleton: true, user_limit: 1_000_000, site_limit: 1_000_000 })).error).toBeTruthy();
    expect((await own.from(COUNTED_JOBS_TABLE).select()).data ?? []).toEqual([]);
    expect((await own.from(COUNTED_JOBS_TABLE).delete().eq("user_id", user.id)).error).toBeTruthy();
  });
});
