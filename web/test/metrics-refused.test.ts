import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { appUrl, Browser, createUser, putPastJobs } from "./app";
import { fakesForThisFile, JOBS_FINISHED, JOBS_REFUSED } from "./metrics-helpers";

const HOUR = 60 * 60_000;
const USER_LIMIT = 20;

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
}));

const fakes = fakesForThisFile();

async function signedInWithPastJobs(count: number) {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  await putPastJobs(
    user,
    Array.from({ length: count }, (_, i) => ({ createdAt: new Date(Date.now() - 23 * HOUR + i * 60_000) })),
  );
  fakes.runpod.script({});
  const refused = (limit?: string) => fakes.grafana.counter(JOBS_REFUSED, { "user.id": user.id, ...(limit ? { limit } : {}) });
  const finished = () => fakes.grafana.counter(JOBS_FINISHED, { "user.id": user.id });
  return { user, browser, refused, finished };
}

async function postToACopyOfTheAppWithSiteLimit(siteLimit: number, browser: Browser, body: unknown) {
  vi.stubEnv("SITE_LIMIT", String(siteLimit));
  vi.resetModules();
  const { POST } = await import("@/app/api/jobs/route");
  const cookie = [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  const request = new NextRequest(`${appUrl}/api/jobs`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    return await POST(request);
  } finally {
    vi.unstubAllEnvs();
  }
}

describe("Jobs refused, as Grafana Cloud receives them", () => {
  it("a Job refused by the User limit adds one for its User with limit user, and is not a finished Job", async () => {
    const { user, browser, refused, finished } = await signedInWithPastJobs(USER_LIMIT);

    const response = await browser.post("/api/jobs", { prompt: "one too many" });
    await processPendingJobs({ userId: user.id });

    expect(response.status).toBe(429);
    await expect.poll(() => refused("user")).toBe(1);
    expect(refused(), "counted under one limit only").toBe(1);
    expect(finished(), "Jobs finished for the refused User").toBeUndefined();
    expect(fakes.grafana.labelValues(JOBS_REFUSED, "endpoint", { "user.id": user.id })).toEqual(["image"]);
  });

  it("a Job that is accepted adds nothing", async () => {
    const { browser, refused } = await signedInWithPastJobs(USER_LIMIT - 1);

    const accepted = await browser.post("/api/jobs", { prompt: "the last one today" });
    const turnedAway = await browser.post("/api/jobs", { prompt: "one too many" });

    expect(accepted.status).toBe(201);
    expect(turnedAway.status).toBe(429);
    await expect.poll(() => refused()).toBe(1);
  });

  it("a Job refused by the Site limit is counted with limit site, and is not a finished Job", async () => {
    const other = await signedInWithPastJobs(1);
    const { user, browser, refused, finished } = await signedInWithPastJobs(0);

    const response = await postToACopyOfTheAppWithSiteLimit(1, browser, { prompt: "one too many for the site" });
    await processPendingJobs({ userId: user.id });

    expect(response.status).toBe(429);
    expect((await response.json()).limit).toBe("site");
    await expect.poll(() => refused("site")).toBe(1);
    expect(refused(), "counted under one limit only").toBe(1);
    expect(finished(), "Jobs finished for the refused User").toBeUndefined();
    expect(other.refused(), "the User whose Job filled the site was refused nothing").toBeUndefined();
    expect(fakes.grafana.labelValues(JOBS_REFUSED, "endpoint", { "user.id": user.id, limit: "site" })).toEqual(["image"]);
    expect(fakes.runpod.requests, "nothing reached Runpod").toHaveLength(0);
  });
});
