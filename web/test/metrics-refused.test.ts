import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { Browser, createUser, putPastJobs } from "./app";
import { FakeGrafana } from "./fake-grafana";
import { FakeRunpod } from "./fake-runpod";

const HOUR = 60 * 60_000;
const USER_LIMIT = 20;

const JOBS_REFUSED = "jobs.refused";
const JOBS_FINISHED = "jobs.finished";

let runpod: FakeRunpod;
let grafana: FakeGrafana;

beforeAll(async () => {
  runpod = await FakeRunpod.start(inject("runpodPort"));
  grafana = await FakeGrafana.start({ port: inject("grafanaPort") });
});

afterAll(async () => {
  await runpod.close();
  await grafana.close();
});

async function signedInWithPastJobs(count: number) {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  await putPastJobs(
    user,
    Array.from({ length: count }, (_, i) => ({ createdAt: new Date(Date.now() - 23 * HOUR + i * 60_000) })),
  );
  runpod.script({});
  const refused = (limit?: string) => grafana.counter(JOBS_REFUSED, { "user.id": user.id, ...(limit ? { limit } : {}) });
  const finished = () => grafana.counter(JOBS_FINISHED, { "user.id": user.id });
  return { user, browser, refused, finished };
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
  });
});
