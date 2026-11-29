import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { Browser, createUser } from "./app";
import { FakeGrafana } from "./fake-grafana";
import { FakeRunpod, type Reply } from "./fake-runpod";

const RUNPOD_CALLS_FAILED = "runpod.calls.failed";

const UNAVAILABLE: Reply = { status: 503, body: { error: "unavailable" } };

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

async function userWithJob() {
  const user = await createUser();
  const browser = new Browser();
  await browser.signIn(user);
  runpod.script({});
  const response = await browser.post("/api/jobs", { prompt: "a lighthouse in fog" });
  expect(response.status).toBe(201);
  const job = await response.json();
  const step = () => processPendingJobs({ userId: user.id });
  return { user, browser, job, step };
}

function failedCalls(labels: { call?: string; status?: string } = {}) {
  return grafana.counter(RUNPOD_CALLS_FAILED, labels) ?? 0;
}

function statusRequests() {
  return runpod.requests.filter((request) => request.path.startsWith("/status/")).length;
}

describe("Failed calls to Runpod, as Grafana Cloud receives them", () => {
  it("a 503 on status through every retry is counted once, with call status and the HTTP status", async () => {
    const { step } = await userWithJob();
    const before = failedCalls({ call: "status", status: "503" });
    const beforeUnderAnyLabels = failedCalls();
    runpod.script({ statuses: [UNAVAILABLE] });

    await step();

    expect(statusRequests(), "the first attempt and three retries").toBe(4);
    await expect.poll(() => failedCalls({ call: "status", status: "503" })).toBe(before + 1);
    expect(failedCalls(), "counted under one call and one status only").toBe(beforeUnderAnyLabels + 1);
  });

  it("a dropped connection is counted with the fixed word for a Runpod that couldn't be reached", async () => {
    const { step } = await userWithJob();
    const before = failedCalls({ call: "status", status: "unreachable" });
    const beforeUnderAnyLabels = failedCalls();
    runpod.script({ statuses: ["drop"] });

    await step();

    await expect.poll(() => failedCalls({ call: "status", status: "unreachable" })).toBe(before + 1);
    expect(failedCalls(), "counted under one call and one status only").toBe(beforeUnderAnyLabels + 1);
  });
});
