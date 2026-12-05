import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeHuggingFace, TEST_HF_TOKEN } from "./fake-hugging-face";
import { FakeRunpodEndpoints, TEST_DEPLOY_KEY } from "./fake-runpod-endpoints";

const script = path.resolve(__dirname, "..", "scripts", "deploy-endpoint.mjs");
const fakeRp = path.resolve(__dirname, "fake-rp.mjs");
const workerFolder = path.resolve(__dirname, "..", "..", "worker");

const ENDPOINT_ID = "gyzts1j879wit5";
const ENDPOINT_NAME = "flux_dev_worker_v2";
const APP_NAME = "flux-image-worker";
const COMMIT = "3333333333333333333333333333333333333333";
const ADAPTER_REPO = "owner-of-the-site/jianzhi-adapter";
const ADAPTER_FILE = "jianzhi_flux_v1_000001750.safetensors";
const ADAPTER_BYTES = Buffer.from("fake paper-cut adapter weights, streamed in place of 172 MB");
const ADAPTER_SHA256 = crypto.createHash("sha256").update(ADAPTER_BYTES).digest("hex");
const LIVE = { id: ENDPOINT_ID, name: ENDPOINT_NAME };
const APP_HOLDING_ONLY_THE_LIVE_ENDPOINT = { name: APP_NAME, environments: [{ name: "default", endpoints: [LIVE] }] };

type Run = { status: number | null; stdout: string; stderr: string; summary: string; rpRuns: RpRun[] };
type RpRun = {
  args: string[];
  cwd: string;
  runtimeTag?: string;
  apiKey?: string;
  runpodUrlOverride?: string;
  huggingFaceUrlOverride?: string;
  hfToken?: string;
  adapterFiles: string[];
};

let fake: FakeRunpodEndpoints;
let huggingFace: FakeHuggingFace;
let scratch: string;
let deployedWorker: string;

beforeAll(async () => {
  fake = await FakeRunpodEndpoints.start();
  huggingFace = await FakeHuggingFace.start();
});

afterAll(async () => {
  await fake.close();
  await huggingFace.close();
});

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-endpoint-"));
  deployedWorker = workerCopy("deployed-commit", { adapter: "false" });
  huggingFace.script({ repo: ADAPTER_REPO, files: { [ADAPTER_FILE]: ADAPTER_BYTES } });
});

// A copy of this repo's worker/ as a commit to deploy, with its IMAGE_ADAPTER line set to `adapter`
// (or removed, as in a commit from before the adapter) and ADAPTER_SHA256 pinned to the fake file's.
function workerCopy(commit: string, { adapter, sha256 = ADAPTER_SHA256 }: { adapter: string | null; sha256?: string }): string {
  const folder = path.join(scratch, commit, "worker");
  fs.mkdirSync(folder, { recursive: true });
  for (const file of ["pins.env", "requirements.txt"]) fs.copyFileSync(path.join(workerFolder, file), path.join(folder, file));
  let code = fs.readFileSync(path.join(workerFolder, "handler.py"), "utf8");
  if (!/^IMAGE_ADAPTER = ".*"$/m.test(code) || !/^ADAPTER_SHA256 = ".*"$/m.test(code)) {
    throw new Error("worker/handler.py has no IMAGE_ADAPTER or ADAPTER_SHA256 line for these tests to set");
  }
  code = code.replace(/^IMAGE_ADAPTER = ".*"\r?\n/m, adapter === null ? "" : `IMAGE_ADAPTER = "${adapter}"\n`);
  code = code.replace(/^ADAPTER_SHA256 = ".*"$/m, `ADAPTER_SHA256 = "${sha256}"`);
  fs.writeFileSync(path.join(folder, "handler.py"), code);
  return folder;
}

function readLines(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

function rpRunFrom(line: string): RpRun {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== "object" || parsed === null || !("args" in parsed) || !Array.isArray(parsed.args)) {
    throw new Error(`the fake rp wrote an unexpected record: ${line}`);
  }
  return {
    args: parsed.args.map(String),
    cwd: "cwd" in parsed ? String(parsed.cwd) : "",
    runtimeTag: "runtimeTag" in parsed && typeof parsed.runtimeTag === "string" ? parsed.runtimeTag : undefined,
    apiKey: "apiKey" in parsed && typeof parsed.apiKey === "string" ? parsed.apiKey : undefined,
    runpodUrlOverride: "runpodUrlOverride" in parsed && typeof parsed.runpodUrlOverride === "string" ? parsed.runpodUrlOverride : undefined,
    huggingFaceUrlOverride:
      "huggingFaceUrlOverride" in parsed && typeof parsed.huggingFaceUrlOverride === "string" ? parsed.huggingFaceUrlOverride : undefined,
    hfToken: "hfToken" in parsed && typeof parsed.hfToken === "string" ? parsed.hfToken : undefined,
    adapterFiles: "adapterFiles" in parsed && Array.isArray(parsed.adapterFiles) ? parsed.adapterFiles.map(String) : [],
  };
}

function deployEndpoint(overrides: Record<string, string | undefined> = {}): Promise<Run> {
  const record = path.join(scratch, "rp-runs.jsonl");
  const summaryFile = path.join(scratch, "summary.md");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUNPOD_API_KEY: TEST_DEPLOY_KEY,
    RUNPOD_ENDPOINT_ID: ENDPOINT_ID,
    COMMIT_SHA: COMMIT,
    DRY_RUN: "true",
    ALLOW_NEW_ENDPOINT: "false",
    DEPLOY_ENDPOINT_RUNPOD_URL: fake.url,
    WORKER_FOLDER: deployedWorker,
    HF_JIANZHI_ADAPTOR_ID: ADAPTER_REPO,
    HF_JIANZHI_LORA_TOKEN: TEST_HF_TOKEN,
    DEPLOY_ENDPOINT_HUGGING_FACE_URL: huggingFace.url,
    RP_COMMAND: JSON.stringify([process.execPath, fakeRp]),
    FAKE_RP_RECORD: record,
    FAKE_RP_DEPLOYS_TO: fake.url,
    FAKE_RP_STDOUT: undefined,
    FAKE_RP_STDERR: undefined,
    FAKE_RP_EXIT: undefined,
    RUNPOD_RUNTIME_TAG: undefined,
    GITHUB_STEP_SUMMARY: summaryFile,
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
    child.on("close", (status) =>
      resolve({
        status,
        stdout,
        stderr,
        summary: fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, "utf8") : "",
        rpRuns: readLines(record).map(rpRunFrom),
      }),
    );
  });
}

function pins(): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of fs.readFileSync(path.join(workerFolder, "pins.env"), "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

describe("Deploy endpoint (dry run)", () => {
  it("builds the upload with the pinned Python and runtime tag when the Endpoint is the one the code names, and writes the summary", async () => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });
    const { PYTHON_VERSION, RUNPOD_RUNTIME_TAG, RUNPOD_VERSION } = pins();

    const run = await deployEndpoint();

    expect(run.status, run.stderr).toBe(0);
    expect(run.rpRuns).toHaveLength(1);
    expect(run.rpRuns[0].args).toEqual(["flash", "deploy", "--build-only", "--python-version", PYTHON_VERSION]);
    expect(run.rpRuns[0].runtimeTag).toBe(RUNPOD_RUNTIME_TAG);
    expect(fs.realpathSync(run.rpRuns[0].cwd)).toBe(fs.realpathSync(deployedWorker));
    for (const fact of [COMMIT, ENDPOINT_NAME, ENDPOINT_ID, RUNPOD_RUNTIME_TAG, RUNPOD_VERSION, "Dry run"]) {
      expect(run.summary).toContain(fact);
    }
    expect(run.stdout).toBe(run.summary);
  });

  it("refuses, before rp runs, when Runpod has no Endpoint with the given id", async () => {
    fake.script({ endpoints: [], app: { name: APP_NAME, environments: [{ name: "default", endpoints: [] }] } });

    const run = await deployEndpoint();

    expect(run.status).toBe(1);
    expect(run.rpRuns).toEqual([]);
    expect(run.summary).toBe("");
    expect(run.stderr).toBe(
      `Deploy endpoint failed: Runpod has no Endpoint with the id ${ENDPOINT_ID} (RUNPOD_ENDPOINT_ID); a deploy would create a new one that the web app doesn't use\n`,
    );
  });

  it("refuses, before rp runs, when the Endpoint with the given id has another name than the code's", async () => {
    const renamedInCode = { id: ENDPOINT_ID, name: "flux_dev_worker" };
    fake.script({ endpoints: [renamedInCode], app: { name: APP_NAME, environments: [{ name: "default", endpoints: [renamedInCode] }] } });

    const run = await deployEndpoint();

    expect(run.status).toBe(1);
    expect(run.rpRuns).toEqual([]);
    expect(run.stderr).toBe(
      `Deploy endpoint failed: the Endpoint ${ENDPOINT_ID} is named "flux_dev_worker", but the code names "${ENDPOINT_NAME}"; a deploy would replace it with a new Endpoint\n`,
    );
  });

  it("refuses, before rp runs, when the App's flash environment holds an Endpoint the code doesn't name", async () => {
    const old = { id: "q6j9yrgkspdmbz", name: "flux_dev_worker" };
    fake.script({ endpoints: [LIVE, old], app: { name: APP_NAME, environments: [{ name: "default", endpoints: [LIVE, old] }] } });

    const run = await deployEndpoint();

    expect(run.status).toBe(1);
    expect(run.rpRuns).toEqual([]);
    expect(run.stderr).toBe(
      `Deploy endpoint failed: the App's flash environment ${APP_NAME}/default holds Endpoints the code doesn't name: "flux_dev_worker" (q6j9yrgkspdmbz); a deploy would delete them\n`,
    );
  });

  it.each([
    ["Runpod has no App with the code's name", undefined],
    ["the App has no default environment", { name: APP_NAME, environments: [{ name: "staging", endpoints: [LIVE] }] }],
    ["the environment holds no Endpoint", { name: APP_NAME, environments: [{ name: "default", endpoints: [] }] }],
  ])("refuses, before rp runs, when the Endpoint isn't in the App's flash environment because %s", async (_why, app) => {
    fake.script({ endpoints: [LIVE], app });

    const run = await deployEndpoint();

    expect(run.status).toBe(1);
    expect(run.rpRuns).toEqual([]);
    expect(run.stderr).toBe(
      `Deploy endpoint failed: the Endpoint ${ENDPOINT_ID} isn't in the App's flash environment ${APP_NAME}/default; a deploy would create a second Endpoint named "${ENDPOINT_NAME}" that the web app doesn't use\n`,
    );
  });

  it("fails with a one-line error, and writes no summary, when rp exits non-zero", async () => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });

    const run = await deployEndpoint({ FAKE_RP_EXIT: "2", FAKE_RP_STDERR: "Error: artifact is 900 MB (limit 500 MB)\n" });

    expect(run.status).toBe(1);
    expect(run.rpRuns).toHaveLength(1);
    expect(run.summary).toBe("");
    expect(run.stderr).toContain("Error: artifact is 900 MB (limit 500 MB)\n");
    expect(run.stderr.endsWith("Deploy endpoint failed: rp flash deploy --build-only exited with status 2; its output is above\n")).toBe(true);
  });

  it.each([
    ["RUNPOD_API_KEY", { RUNPOD_API_KEY: undefined }],
    ["RUNPOD_ENDPOINT_ID", { RUNPOD_ENDPOINT_ID: "" }],
    ["RUNPOD_API_KEY, RUNPOD_ENDPOINT_ID", { RUNPOD_API_KEY: "", RUNPOD_ENDPOINT_ID: undefined }],
  ])("fails naming %s when it's missing, before any request", async (missing, overrides) => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });

    const run = await deployEndpoint(overrides);

    expect(run.status).toBe(1);
    expect(fake.requests).toEqual([]);
    expect(run.rpRuns).toEqual([]);
    expect(run.stderr).toBe(`Deploy endpoint failed: missing ${missing}\n`);
  });

  it.each([
    ["", '""'],
    [undefined, '""'],
    ["yes", '"yes"'],
  ])("refuses DRY_RUN %j, which is neither true nor false, before any request", async (dryRun, shown) => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });

    const run = await deployEndpoint({ DRY_RUN: dryRun });

    expect(run.status).toBe(1);
    expect(fake.requests).toEqual([]);
    expect(run.rpRuns).toEqual([]);
    expect(run.stderr).toBe(`Deploy endpoint failed: DRY_RUN must be true or false, not ${shown}\n`);
  });

  it("never makes a real deploy", async () => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT, endpointsAfterDeploy: [] });

    const run = await deployEndpoint({ DRY_RUN: "true", ALLOW_NEW_ENDPOINT: "true" });

    expect(run.status, run.stderr).toBe(0);
    expect(run.rpRuns.map((rpRun) => rpRun.args)).toEqual([["flash", "deploy", "--build-only", "--python-version", pins().PYTHON_VERSION]]);
    expect(fake.deploys).toBe(0);
    expect(fake.changingRequests).toEqual([]);
  });

  it("passes the key to rp only through its environment, and never writes it to the output or the summary", async () => {
    const runs = [];
    const leaky = { FAKE_RP_STDOUT: `using key ${TEST_DEPLOY_KEY}\n`, FAKE_RP_STDERR: `Authorization: Bearer ${TEST_DEPLOY_KEY}` };
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });
    runs.push(await deployEndpoint(leaky));
    runs.push(await deployEndpoint({ ...leaky, FAKE_RP_EXIT: "1" }));
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT, apiAnswer: 401 });
    runs.push(await deployEndpoint());
    fake.script({ endpoints: [], app: undefined, endpointsAfterDeploy: [{ id: "newid0000000001", name: ENDPOINT_NAME }] });
    runs.push(await deployEndpoint({ ...leaky, DRY_RUN: "false", ALLOW_NEW_ENDPOINT: "true" }));
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT, endpointsAfterDeploy: [] });
    runs.push(await deployEndpoint({ ...leaky, DRY_RUN: "false" }));

    expect(runs.map((run) => run.status)).toEqual([0, 1, 1, 0, 1]);
    expect(runs[0].rpRuns[0].apiKey).toBe(TEST_DEPLOY_KEY);
    expect(runs[0].rpRuns[0].args.join(" ")).not.toContain(TEST_DEPLOY_KEY);
    expect(runs[0].stderr).toContain("using key ***");
    for (const run of runs) expect(run.stdout + run.stderr + run.summary).not.toContain(TEST_DEPLOY_KEY);
  });

  it("keeps its own Runpod address override, DEPLOY_ENDPOINT_RUNPOD_URL, out of rp's environment", async () => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });

    const run = await deployEndpoint();

    expect(run.status, run.stderr).toBe(0);
    expect(fake.requests.length, "the script's reads went to the override").toBeGreaterThan(0);
    expect(run.rpRuns).toHaveLength(1);
    expect(run.rpRuns[0].runpodUrlOverride, "rp would send a real deploy to the override").toBeUndefined();
  });

  it("sends Runpod only reads: REST GETs and a GraphQL query, never a mutation", async () => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });

    const run = await deployEndpoint();

    expect(run.status, run.stderr).toBe(0);
    expect(fake.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `GET /v2/serverless/${ENDPOINT_ID}`,
      "POST /graphql",
    ]);
    expect(fake.changingRequests).toEqual([]);
    expect(fake.requests.every((request) => request.authorization === `Bearer ${TEST_DEPLOY_KEY}`)).toBe(true);
  });

  it("fails with the status when Runpod answers an error", async () => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT, apiAnswer: 401 });

    const run = await deployEndpoint();

    expect(run.status).toBe(1);
    expect(run.rpRuns).toEqual([]);
    expect(run.stderr).toBe(`Deploy endpoint failed: Runpod answered 401 to GET /v2/serverless/${ENDPOINT_ID}\n`);
  });

  it("deploys the Worker folder WORKER_FOLDER names, with that folder's pins", async () => {
    const chosenWorker = workerCopy("chosen-commit", { adapter: "false" });
    fs.writeFileSync(path.join(chosenWorker, "pins.env"), "RUNPOD_VERSION=9.9.9\nRUNPOD_RUNTIME_TAG=chosen-tag\nPYTHON_VERSION=3.99\n");
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });

    const run = await deployEndpoint({ WORKER_FOLDER: chosenWorker });

    expect(run.status, run.stderr).toBe(0);
    expect(run.rpRuns).toHaveLength(1);
    expect(fs.realpathSync(run.rpRuns[0].cwd)).toBe(fs.realpathSync(chosenWorker));
    expect(run.rpRuns[0].args).toEqual(["flash", "deploy", "--build-only", "--python-version", "3.99"]);
    expect(run.rpRuns[0].runtimeTag).toBe("chosen-tag");
    expect(run.summary).toContain("9.9.9");
  });

  it("refuses, before any request, a Worker folder from before this workflow, which has no pins.env", async () => {
    const olderWorker = path.join(scratch, "older-commit", "worker");
    fs.mkdirSync(olderWorker, { recursive: true });
    fs.copyFileSync(path.join(workerFolder, "handler.py"), path.join(olderWorker, "handler.py"));
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });

    const run = await deployEndpoint({ WORKER_FOLDER: olderWorker });

    expect(run.status).toBe(1);
    expect(fake.requests).toEqual([]);
    expect(run.rpRuns).toEqual([]);
    expect(run.stderr).toBe(
      "Deploy endpoint failed: the commit's worker/ has no pins.env, so it predates this workflow; deploy it by hand as worker/README.md's \"Deploying by hand\" says\n",
    );
  });

  it("is not stopped by an Endpoint outside the App's flash environment, and reads the App by its name in the code", async () => {
    const elsewhere = { id: "q6j9yrgkspdmbz", name: "flux_dev_worker" };
    fake.script({
      endpoints: [LIVE, elsewhere],
      app: { name: APP_NAME, environments: [{ name: "default", endpoints: [LIVE] }, { name: "staging", endpoints: [elsewhere] }] },
    });

    const run = await deployEndpoint();

    expect(run.status, run.stderr).toBe(0);
    const graphql = fake.requests.filter((request) => request.path === "/graphql");
    expect(graphql).toHaveLength(1);
    expect(graphql[0].body).toMatchObject({ variables: { flashAppName: APP_NAME } });
  });
});

describe("Deploy endpoint (real deploy)", () => {
  it("deploys once with the pinned Python and runtime tag, confirms the Endpoint kept its id, and writes the summary", async () => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT, endpointsAfterDeploy: [LIVE] });
    const { PYTHON_VERSION, RUNPOD_RUNTIME_TAG, RUNPOD_VERSION } = pins();

    const run = await deployEndpoint({ DRY_RUN: "false" });

    expect(run.status, run.stderr).toBe(0);
    expect(run.rpRuns).toHaveLength(1);
    expect(run.rpRuns[0].args).toEqual(["flash", "deploy", "--python-version", PYTHON_VERSION]);
    expect(run.rpRuns[0].runtimeTag).toBe(RUNPOD_RUNTIME_TAG);
    expect(fs.realpathSync(run.rpRuns[0].cwd)).toBe(fs.realpathSync(deployedWorker));
    expect(fake.deploys).toBe(1);
    expect(fake.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `GET /v2/serverless/${ENDPOINT_ID}`,
      "POST /graphql",
      "GET /v2/serverless",
    ]);
    for (const fact of [COMMIT, ENDPOINT_NAME, ENDPOINT_ID, RUNPOD_RUNTIME_TAG, RUNPOD_VERSION]) {
      expect(run.summary).toContain(fact);
    }
    expect(run.summary).toContain("Real deploy: the Endpoint was deployed and kept its id.");
    expect(run.summary).not.toContain("Dry run");
    expect(run.stdout).toBe(run.summary);
  });

  it.each([
    ["has another id", [{ id: "newid0000000001", name: ENDPOINT_NAME }], "has the id newid0000000001"],
    ["is gone", [{ id: "q6j9yrgkspdmbz", name: "flux_dev_worker" }], "is missing"],
  ])("fails, and writes no summary, when after the deploy the Endpoint the code names %s", async (_why, after, found) => {
    const others = [
      { id: "other0000000001", name: "other_a" },
      { id: "other0000000002", name: "other_b" },
    ];
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT, endpointsAfterDeploy: [...others, ...after] });

    const run = await deployEndpoint({ DRY_RUN: "false" });

    expect(run.status).toBe(1);
    expect(fake.deploys).toBe(1);
    expect(run.summary).toBe("");
    expect(run.stderr).toBe(
      `Deploy endpoint failed: after the deploy, the Endpoint named "${ENDPOINT_NAME}" ${found}, not ${ENDPOINT_ID} (RUNPOD_ENDPOINT_ID); the web app sends Jobs to an Endpoint that the deploy replaced\n`,
    );
  });

  it("fails with a one-line error, and confirms nothing, when the real rp flash deploy exits non-zero", async () => {
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });

    const run = await deployEndpoint({ DRY_RUN: "false", FAKE_RP_EXIT: "1", FAKE_RP_STDERR: "Error: GPU pool unavailable\n" });

    expect(run.status).toBe(1);
    expect(run.summary).toBe("");
    expect(fake.requests.map((request) => request.path)).not.toContain("/v2/serverless");
    expect(run.stderr.endsWith("Deploy endpoint failed: rp flash deploy exited with status 1; its output is above\n")).toBe(true);
  });
});

const OLD = { id: "q6j9yrgkspdmbz", name: "flux_dev_worker" };
const GUARDED_CASES: [string, Parameters<FakeRunpodEndpoints["script"]>[0]][] = [
  ["Runpod has no Endpoint with the given id", { endpoints: [], app: { name: APP_NAME, environments: [{ name: "default", endpoints: [] }] } }],
  ["the Endpoint with the given id has another name", { endpoints: [{ ...LIVE, name: OLD.name }], app: { name: APP_NAME, environments: [{ name: "default", endpoints: [{ ...LIVE, name: OLD.name }] }] } }],
  ["the environment holds an Endpoint the code doesn't name", { endpoints: [LIVE, OLD], app: { name: APP_NAME, environments: [{ name: "default", endpoints: [LIVE, OLD] }] } }],
  ["the Endpoint isn't in the App's environment", { endpoints: [LIVE], app: undefined }],
];

describe("Deploy endpoint's guard on a real deploy", () => {
  it.each(GUARDED_CASES)("refuses, before rp runs, when %s and allow_new_endpoint is off", async (_why, state) => {
    fake.script(state);

    const run = await deployEndpoint({ DRY_RUN: "false" });

    expect(run.status).toBe(1);
    expect(run.rpRuns).toEqual([]);
    expect(fake.deploys).toBe(0);
    expect(run.summary).toBe("");
    expect(run.stderr).toMatch(/^Deploy endpoint failed: .+\n$/);
  });

  it.each(GUARDED_CASES)("deploys when %s and allow_new_endpoint is on, listing what it allowed", async (_why, state) => {
    fake.script({ ...state, endpointsAfterDeploy: [LIVE] });

    const run = await deployEndpoint({ DRY_RUN: "false", ALLOW_NEW_ENDPOINT: "true" });

    expect(run.status, run.stderr).toBe(0);
    expect(fake.deploys).toBe(1);
    expect(run.summary).toContain("Allowed by `allow_new_endpoint`: ");
    expect(run.stderr).toContain("Allowed by ALLOW_NEW_ENDPOINT: ");
  });
});

describe("Deploy endpoint with allow_new_endpoint", () => {
  const NEW_ID = "newid0000000001";
  const BEFORE_THE_RENAME = { id: ENDPOINT_ID, name: "flux_dev_worker" };

  it("deploys a renamed Endpoint, and the summary names the new id and both places to change to it", async () => {
    fake.script({
      endpoints: [BEFORE_THE_RENAME],
      app: { name: APP_NAME, environments: [{ name: "default", endpoints: [BEFORE_THE_RENAME] }] },
      endpointsAfterDeploy: [{ id: NEW_ID, name: ENDPOINT_NAME }],
    });

    const run = await deployEndpoint({ DRY_RUN: "false", ALLOW_NEW_ENDPOINT: "true" });

    expect(run.status, run.stderr).toBe(0);
    expect(run.rpRuns.map((rpRun) => rpRun.args)).toEqual([["flash", "deploy", "--python-version", pins().PYTHON_VERSION]]);
    expect(fake.deploys).toBe(1);
    expect(run.summary).toContain(`| Endpoint | \`${ENDPOINT_NAME}\` (\`${NEW_ID}\`) |`);
    expect(run.summary).toContain(
      `The Endpoint's id changed from \`${ENDPOINT_ID}\` to \`${NEW_ID}\`. Change the web pod's \`RUNPOD_ENDPOINT_ID\` and the repository variable \`RUNPOD_ENDPOINT_ID\` to \`${NEW_ID}\`; until then the web app sends Jobs to the old id.`,
    );
    expect(run.summary).toContain(
      `Allowed by \`allow_new_endpoint\`: the Endpoint ${ENDPOINT_ID} is named "flux_dev_worker", but the code names "${ENDPOINT_NAME}"`,
    );
    expect(run.stdout).toBe(run.summary);
  });
});

describe("Deploy endpoint with the paper-cut adapter declared on", () => {
  const adapterPath = () => path.join(deployedWorker, "adapters", ADAPTER_FILE);

  beforeEach(() => {
    deployedWorker = workerCopy("deployed-commit", { adapter: "true" });
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT, endpointsAfterDeploy: [LIVE] });
  });

  it.each([
    ["a dry run", "true"],
    ["a real deploy", "false"],
  ])("on %s, fetches the file from Hugging Face into the Worker folder before rp runs, and the deploy goes ahead", async (_kind, dryRun) => {
    const run = await deployEndpoint({ DRY_RUN: dryRun });

    expect(run.status, run.stderr).toBe(0);
    expect(huggingFace.requests.map((request) => request.path)).toEqual([`/${ADAPTER_REPO}/resolve/main/${ADAPTER_FILE}`]);
    expect(huggingFace.requests[0].authorization).toBe(`Bearer ${TEST_HF_TOKEN}`);
    expect(fs.readFileSync(adapterPath())).toEqual(ADAPTER_BYTES);
    expect(run.rpRuns).toHaveLength(1);
    expect(run.rpRuns[0].adapterFiles).toEqual([ADAPTER_FILE]);
    expect(run.summary).toContain(`| Paper-cut adapter | included: \`${ADAPTER_FILE}\`, fetched from \`${ADAPTER_REPO}\` |`);
  });

  it("follows Hugging Face's redirect to its file host without sending the token there", async () => {
    huggingFace.script({ repo: ADAPTER_REPO, files: { [ADAPTER_FILE]: ADAPTER_BYTES }, redirectToCdn: true });

    const run = await deployEndpoint();

    expect(run.status, run.stderr).toBe(0);
    expect(huggingFace.requests.map((request) => [request.host, request.authorization])).toEqual([
      ["hub", `Bearer ${TEST_HF_TOKEN}`],
      ["cdn", undefined],
    ]);
    expect(fs.readFileSync(adapterPath())).toEqual(ADAPTER_BYTES);
  });

  it("doesn't fetch a file already in place with the pinned SHA-256, and then needs neither the variable nor the token", async () => {
    fs.mkdirSync(path.dirname(adapterPath()), { recursive: true });
    fs.writeFileSync(adapterPath(), ADAPTER_BYTES);

    const run = await deployEndpoint({ HF_JIANZHI_ADAPTOR_ID: undefined, HF_JIANZHI_LORA_TOKEN: undefined });

    expect(run.status, run.stderr).toBe(0);
    expect(huggingFace.requests).toEqual([]);
    expect(run.rpRuns[0].adapterFiles).toEqual([ADAPTER_FILE]);
    expect(run.summary).toContain(`| Paper-cut adapter | included: \`${ADAPTER_FILE}\`, already in the Worker folder |`);
  });

  it("fetches the file again over one in place whose SHA-256 isn't the pinned one", async () => {
    fs.mkdirSync(path.dirname(adapterPath()), { recursive: true });
    fs.writeFileSync(adapterPath(), "an older checkpoint");

    const run = await deployEndpoint();

    expect(run.status, run.stderr).toBe(0);
    expect(huggingFace.requests).toHaveLength(1);
    expect(fs.readFileSync(adapterPath())).toEqual(ADAPTER_BYTES);
    expect(run.summary).toContain(
      `| Paper-cut adapter | included: \`${ADAPTER_FILE}\`, fetched from \`${ADAPTER_REPO}\`, replacing a file in the Worker folder whose SHA-256 wasn't the pinned one |`,
    );
  });

  it.each(["../x", "owner/..", "owner/../x", ".owner/name", "owner/.name", "own..er/name", "owner/na..me"])(
    "refuses before any request an HF_JIANZHI_ADAPTOR_ID of %s, whose owner or name starts with a dot or holds two",
    async (repo) => {
      const run = await deployEndpoint({ HF_JIANZHI_ADAPTOR_ID: repo });

      expect(run.status).toBe(1);
      expect(huggingFace.requests).toEqual([]);
      expect(fake.requests).toEqual([]);
      expect(run.rpRuns).toEqual([]);
      expect(run.stderr).toBe(
        `Deploy endpoint failed: HF_JIANZHI_ADAPTOR_ID must be a Hugging Face repository id such as owner/name, not ${JSON.stringify(repo)}\n`,
      );
    },
  );

  describe.each([
    ["a dry run", "true"],
    ["a real deploy", "false"],
  ])("on %s", (_kind, dryRun) => {
    it.each([
      [401, "the token can't read the repository"],
      [404, "the repository has no such file"],
    ])("refuses before rp runs, or Runpod is asked anything, when Hugging Face answers %i (%s)", async (answer) => {
      huggingFace.script({ repo: ADAPTER_REPO, files: { [ADAPTER_FILE]: ADAPTER_BYTES }, answer });

      const run = await deployEndpoint({ DRY_RUN: dryRun });

      expect(run.status).toBe(1);
      expect(run.rpRuns).toEqual([]);
      expect(fake.requests).toEqual([]);
      expect(fake.deploys).toBe(0);
      expect(run.summary).toBe("");
      expect(run.stderr.split("\n").at(-2)).toBe(
        `Deploy endpoint failed: Hugging Face answered ${answer} to the download of the adapter file ${ADAPTER_FILE} from the Hugging Face repository ${ADAPTER_REPO}`,
      );
      expect(fs.existsSync(path.join(deployedWorker, "adapters", ADAPTER_FILE))).toBe(false);
    });

    it("refuses before rp runs when Hugging Face can't be reached", async () => {
      const run = await deployEndpoint({ DRY_RUN: dryRun, DEPLOY_ENDPOINT_HUGGING_FACE_URL: "http://127.0.0.1:1" });

      expect(run.status).toBe(1);
      expect(run.rpRuns).toEqual([]);
      expect(fake.requests).toEqual([]);
      expect(run.stderr.split("\n").at(-2)).toMatch(
        new RegExp(`^Deploy endpoint failed: couldn't download the adapter file ${ADAPTER_FILE} from the Hugging Face repository ${ADAPTER_REPO}: .+$`),
      );
    });

    it("refuses before rp runs, and leaves no file behind, when the fetched file's SHA-256 isn't the pinned one", async () => {
      const pinned = "0".repeat(64);
      deployedWorker = workerCopy("pinned-elsewhere", { adapter: "true", sha256: pinned });

      const run = await deployEndpoint({ DRY_RUN: dryRun });

      expect(run.status).toBe(1);
      expect(run.rpRuns).toEqual([]);
      expect(fake.requests).toEqual([]);
      expect(run.summary).toBe("");
      expect(run.stderr.split("\n").at(-2)).toBe(
        `Deploy endpoint failed: the download of the adapter file ${ADAPTER_FILE} from the Hugging Face repository ${ADAPTER_REPO} has SHA-256 ${ADAPTER_SHA256}, not ADAPTER_SHA256 ${pinned} in worker/handler.py; upload the right file to the repository, or pin its SHA-256`,
      );
      expect(fs.readdirSync(path.join(deployedWorker, "adapters"))).toEqual([]);
    });
  });

  it.each([
    [{ HF_JIANZHI_ADAPTOR_ID: undefined }, "the repository variable HF_JIANZHI_ADAPTOR_ID"],
    [{ HF_JIANZHI_LORA_TOKEN: "" }, "the production environment's secret HF_JIANZHI_LORA_TOKEN"],
    [
      { HF_JIANZHI_ADAPTOR_ID: "", HF_JIANZHI_LORA_TOKEN: undefined },
      "the repository variable HF_JIANZHI_ADAPTOR_ID and the production environment's secret HF_JIANZHI_LORA_TOKEN",
    ],
  ])("refuses before any request, saying what to set, when %o is missing", async (overrides, toSet) => {
    const run = await deployEndpoint(overrides);

    expect(run.status).toBe(1);
    expect(huggingFace.requests).toEqual([]);
    expect(fake.requests).toEqual([]);
    expect(run.rpRuns).toEqual([]);
    expect(run.stderr).toBe(
      `Deploy endpoint failed: IMAGE_ADAPTER is true in worker/handler.py and adapters/${ADAPTER_FILE} isn't in the Worker folder, so the deploy fetches it from Hugging Face; set ${toSet}, as worker/README.md says\n`,
    );
  });

  it("passes the token only to the fetch: never to rp, never to the output or the summary", async () => {
    const leaky = { FAKE_RP_STDOUT: `token ${TEST_HF_TOKEN}\n`, FAKE_RP_STDERR: `Authorization: Bearer ${TEST_HF_TOKEN}\n` };
    const runs = [await deployEndpoint(leaky), await deployEndpoint({ ...leaky, DRY_RUN: "false", FAKE_RP_EXIT: "1" })];
    huggingFace.script({ repo: ADAPTER_REPO, files: { [ADAPTER_FILE]: ADAPTER_BYTES }, answer: 401 });
    fs.rmSync(path.join(deployedWorker, "adapters"), { recursive: true });
    runs.push(await deployEndpoint());

    expect(runs.map((run) => run.status)).toEqual([0, 1, 1]);
    expect(runs[0].rpRuns[0].hfToken).toBeUndefined();
    expect(runs[0].rpRuns[0].huggingFaceUrlOverride, "the script's own Hugging Face address override").toBeUndefined();
    expect(runs[0].stderr).toContain("token ***");
    for (const run of runs) expect(run.stdout + run.stderr + run.summary).not.toContain(TEST_HF_TOKEN);
  });
});

describe.each([
  ["declared off", "false", "`IMAGE_ADAPTER` is not `true`"],
  ["not declared, as in a commit from before the adapter", null, "the code declares no `IMAGE_ADAPTER`"],
])("Deploy endpoint with the paper-cut adapter %s", (_how, adapter, why) => {
  it("fetches nothing and needs neither the variable nor the token", async () => {
    deployedWorker = workerCopy("deployed-commit-without-adapter", { adapter });
    fake.script({ endpoints: [LIVE], app: APP_HOLDING_ONLY_THE_LIVE_ENDPOINT });

    const run = await deployEndpoint({ HF_JIANZHI_ADAPTOR_ID: undefined, HF_JIANZHI_LORA_TOKEN: undefined });

    expect(run.status, run.stderr).toBe(0);
    expect(huggingFace.requests).toEqual([]);
    expect(run.rpRuns).toHaveLength(1);
    expect(run.rpRuns[0].adapterFiles).toEqual([]);
    expect(run.summary).toContain(`| Paper-cut adapter | not included: ${why} |`);
  });
});
