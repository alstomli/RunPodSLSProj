import { spawn } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeRunpodPods, TEST_POD } from "./fake-runpod-pods";

const script = path.resolve(__dirname, "..", "scripts", "deploy-web.mjs");

const OLD_IMAGE = "docker.io/someone/runpodslsproj-web:1111111111111111111111111111111111111111";
const NEW_IMAGE = "docker.io/someone/runpodslsproj-web:2222222222222222222222222222222222222222";

type Run = { status: number | null; stdout: string; stderr: string };

let fake: FakeRunpodPods;

beforeAll(async () => {
  fake = await FakeRunpodPods.start();
});

afterAll(() => fake.close());

function deploy(overrides: Record<string, string | undefined> = {}): Promise<Run> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUNPOD_DEPLOY_API_KEY: TEST_POD.apiKey,
    RUNPOD_WEB_POD_ID: TEST_POD.id,
    IMAGE: NEW_IMAGE,
    DRY_RUN: "false",
    RUNPOD_PODS_API_BASE: fake.apiBase,
    WEB_SITE_URL: fake.siteUrl,
    DEPLOY_POLL_INTERVAL_MS: "10",
    DEPLOY_START_LIMIT_MS: "500",
    DEPLOY_HEALTH_LIMIT_MS: "500",
    GITHUB_STEP_SUMMARY: undefined,
    ...overrides,
  };
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

describe("Deploy web", () => {
  it("points a pod on an older image at the new one, waits for it to start and for the site to answer", async () => {
    fake.script({ pod: { image: OLD_IMAGE, status: "RUNNING" }, statusesAfterPatch: ["STARTING", "STARTING", "RUNNING"] });

    const run = await deploy();

    expect(run.status).toBe(0);
    expect(fake.patches.map((patch) => patch.body)).toEqual([{ image: NEW_IMAGE }]);
    expect(fake.patches[0].path).toBe(`/v2/pods/${TEST_POD.id}`);
    expect(fake.siteRequests.at(-1)?.path).toBe("/site/sign-in");
    expect(run.stdout).toContain(OLD_IMAGE);
    expect(run.stdout).toContain(NEW_IMAGE);
    expect(run.stdout).toContain("To roll back, run Deploy web with the tag `1111111111111111111111111111111111111111`");
  });

  it("leaves a pod that already runs the image alone", async () => {
    fake.script({ pod: { image: NEW_IMAGE, status: "RUNNING" } });

    const run = await deploy();

    expect(run.status).toBe(0);
    expect(fake.patches).toEqual([]);
    expect(run.stdout).toContain(`already runs \`${NEW_IMAGE}\``);
  });

  it("refuses a pod that isn't running and says to start it first", async () => {
    fake.script({ pod: { image: OLD_IMAGE, status: "EXITED" } });

    const run = await deploy();

    expect(run.status).toBe(1);
    expect(fake.patches).toEqual([]);
    expect(run.stderr).toContain("the pod is EXITED, not RUNNING; start it in the Runpod console first");
  });

  it("changes nothing on a dry run, and still writes the summary", async () => {
    fake.script({ pod: { image: OLD_IMAGE, status: "RUNNING" } });

    const run = await deploy({ DRY_RUN: "true" });

    expect(run.status).toBe(0);
    expect(fake.patches).toEqual([]);
    expect(run.stdout).toContain("Dry run: the pod was not changed");
    expect(run.stdout).toContain(OLD_IMAGE);
    expect(run.stdout).toContain(NEW_IMAGE);
  });

  it("fails when the pod reaches ERROR after the image is changed", async () => {
    fake.script({ pod: { image: OLD_IMAGE, status: "RUNNING" }, statusesAfterPatch: ["STARTING", "ERROR"] });

    const run = await deploy();

    expect(run.status).toBe(1);
    expect(fake.patches).toHaveLength(1);
    expect(run.stderr).toContain("the pod reached ERROR");
  });

  it("fails when the pod isn't running again within the limit", async () => {
    fake.script({ pod: { image: OLD_IMAGE, status: "RUNNING" }, statusesAfterPatch: ["STARTING"] });

    const run = await deploy({ DEPLOY_START_LIMIT_MS: "100" });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain("the pod wasn't RUNNING within 0.1 s (last status STARTING)");
  });

  it("fails when the site never answers 200", async () => {
    fake.script({ pod: { image: OLD_IMAGE, status: "RUNNING" }, siteAnswer: 503 });

    const run = await deploy({ DEPLOY_HEALTH_LIMIT_MS: "100" });

    expect(run.status).toBe(1);
    expect(fake.patches).toHaveLength(1);
    expect(run.stderr).toContain(`${fake.siteUrl}/sign-in didn't answer 200 within 0.1 s (last answer 503)`);
  });

  it.each([
    ["RUNPOD_DEPLOY_API_KEY", { RUNPOD_DEPLOY_API_KEY: undefined }],
    ["RUNPOD_WEB_POD_ID", { RUNPOD_WEB_POD_ID: "" }],
    ["RUNPOD_DEPLOY_API_KEY, RUNPOD_WEB_POD_ID", { RUNPOD_DEPLOY_API_KEY: "", RUNPOD_WEB_POD_ID: undefined }],
  ])("fails naming %s when it's missing, before any request", async (missing, overrides) => {
    fake.script({ pod: { image: OLD_IMAGE, status: "RUNNING" } });

    const run = await deploy(overrides);

    expect(run.status).toBe(1);
    expect(fake.requests).toEqual([]);
    expect(run.stderr).toContain(`Deploy web failed: missing ${missing}\n`);
  });

  it.each([401, 404])("fails with the status when Runpod answers %i", async (answer) => {
    fake.script({ pod: { image: OLD_IMAGE, status: "RUNNING" }, apiAnswer: answer });

    const run = await deploy();

    expect(run.status).toBe(1);
    expect(fake.patches).toEqual([]);
    expect(run.stderr).toContain(`Runpod answered ${answer} to GET /pods/${TEST_POD.id}`);
  });

  it("never writes the key to its output", async () => {
    const runs = [];
    fake.script({ pod: { image: OLD_IMAGE, status: "RUNNING" }, statusesAfterPatch: ["STARTING", "RUNNING"] });
    runs.push(await deploy());
    fake.script({ pod: { image: OLD_IMAGE, status: "RUNNING" }, apiAnswer: 401 });
    runs.push(await deploy());

    expect(fake.requests[0].authorization).toBe(`Bearer ${TEST_POD.apiKey}`);
    for (const run of runs) expect(run.stdout + run.stderr).not.toContain(TEST_POD.apiKey);
  });
});
