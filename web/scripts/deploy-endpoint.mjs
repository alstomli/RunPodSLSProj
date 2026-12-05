import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const REQUEST_TIMEOUT_MS = 30_000;
const FLASH_DEFAULT_ENVIRONMENT = "default";
const RUNPOD_URL_OVERRIDE = "DEPLOY_ENDPOINT_RUNPOD_URL";
const HUGGING_FACE_URL_OVERRIDE = "DEPLOY_ENDPOINT_HUGGING_FACE_URL";
const ADAPTER_REPO_VARIABLE = "IMAGE_ADAPTER_REPO";
const ADAPTER_TOKEN_SECRET = "HF_ADAPTER_TOKEN";
const NOT_FOR_RP = [RUNPOD_URL_OVERRIDE, HUGGING_FACE_URL_OVERRIDE, ADAPTER_REPO_VARIABLE, ADAPTER_TOKEN_SECRET];
const ADAPTER_DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const MOST_REDIRECTS = 5;
const QUERY_FLASH_APP_BY_NAME = `
query getFlashAppByName($flashAppName: String!) {
    flashAppByName(flashAppName: $flashAppName) {
        id
        name
        flashEnvironments {
            id
            name
            endpoints { id name }
        }
    }
}
`;
const REPO_WORKER_FOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "worker");

class DeployError extends Error {}

const log = (line) => process.stderr.write(`${line}\n`);

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

const withoutTrailingSlashes = (url) => url.replace(/\/+$/, "");

function readPins(workerFolder) {
  const pinsFile = path.join(workerFolder, "pins.env");
  if (!fs.existsSync(pinsFile)) {
    throw new DeployError(
      `the commit's worker/ has no pins.env, so it predates this workflow; deploy it by hand as worker/README.md's "Deploying by hand" says`,
    );
  }
  const pins = {};
  for (const line of fs.readFileSync(pinsFile, "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (match) pins[match[1]] = match[2];
  }
  const missing = ["RUNPOD_VERSION", "RUNPOD_RUNTIME_TAG", "PYTHON_VERSION"].filter((name) => !pins[name]);
  if (missing.length) throw new DeployError(`worker/pins.env has no ${missing.join(", ")}`);
  return pins;
}

function pythonString(code, name) {
  const match = code.match(new RegExp(`^${name}\\s*=\\s*"([^"]+)"\\s*$`, "m"));
  if (!match) throw new DeployError(`worker/handler.py has no ${name} = "..." line`);
  return match[1];
}

function readAdapter(code) {
  const declared = code.match(/^IMAGE_ADAPTER\s*=\s*"([^"]*)"\s*$/m);
  if (declared?.[1] !== "true") return { on: false, declared: declared !== null };
  const file = pythonString(code, "ADAPTER_FILE");
  if (path.basename(file) !== file) throw new DeployError(`worker/handler.py's ADAPTER_FILE ${JSON.stringify(file)} isn't a plain file name`);
  const sha256 = pythonString(code, "ADAPTER_SHA256");
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new DeployError("worker/handler.py's ADAPTER_SHA256 isn't 64 lowercase hex characters");
  return { on: true, file, sha256 };
}

function readWorkerCode(workerFolder) {
  const code = fs.readFileSync(path.join(workerFolder, "handler.py"), "utf8");
  const app = code.match(/\bApp\(\s*APP_NAME\s*(?:,\s*env\s*=\s*"([^"]+)"\s*)?\)/);
  if (!app) throw new DeployError('worker/handler.py has no App(APP_NAME) or App(APP_NAME, env="...")');
  if (!/@app\.queue\(\s*name\s*=\s*ENDPOINT_NAME\b/.test(code)) {
    throw new DeployError("worker/handler.py has no @app.queue(name=ENDPOINT_NAME, ...)");
  }
  return {
    appName: pythonString(code, "APP_NAME"),
    environmentName: app[1] ?? FLASH_DEFAULT_ENVIRONMENT,
    endpointName: pythonString(code, "ENDPOINT_NAME"),
    adapter: readAdapter(code),
  };
}

// Every secret the script is given, which redact() replaces with *** wherever it prints.
const secretsIn = (env) => [env.RUNPOD_API_KEY, env[ADAPTER_TOKEN_SECRET]].filter(Boolean);

function settingsFrom(env) {
  const workerFolder = path.resolve(env.WORKER_FOLDER || REPO_WORKER_FOLDER);
  const missing = ["RUNPOD_API_KEY", "RUNPOD_ENDPOINT_ID", "COMMIT_SHA"].filter((name) => !env[name]);
  if (missing.length) throw new DeployError(`missing ${missing.join(", ")}`);
  if (env.DRY_RUN !== "true" && env.DRY_RUN !== "false") {
    throw new DeployError(`DRY_RUN must be true or false, not ${JSON.stringify(env.DRY_RUN ?? "")}`);
  }
  return {
    dryRun: env.DRY_RUN === "true",
    allowNewEndpoint: env.ALLOW_NEW_ENDPOINT === "true",
    apiKey: env.RUNPOD_API_KEY,
    endpointId: env.RUNPOD_ENDPOINT_ID,
    commit: env.COMMIT_SHA,
    apiBase: withoutTrailingSlashes(env[RUNPOD_URL_OVERRIDE] || "https://api.runpod.io"),
    huggingFaceBase: withoutTrailingSlashes(env[HUGGING_FACE_URL_OVERRIDE] || "https://huggingface.co"),
    adapterRepo: env[ADAPTER_REPO_VARIABLE] || "",
    adapterToken: env[ADAPTER_TOKEN_SECRET] || "",
    secrets: secretsIn(env),
    rpCommand: env.RP_COMMAND ? JSON.parse(env.RP_COMMAND) : ["rp"],
    workerFolder,
    pins: readPins(workerFolder),
    ...readWorkerCode(workerFolder),
  };
}

async function request(settings, label, url, init = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${settings.apiKey}`, Accept: "application/json", ...init.headers },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new DeployError(`Runpod didn't answer ${label}: ${messageOf(error)}`);
  }
  return response;
}

async function readJson(settings, label, url, { init = {}, nullWhenNotFound = false } = {}) {
  const response = await request(settings, label, url, init);
  if (nullWhenNotFound && response.status === 404) return null;
  if (!response.ok) throw new DeployError(`Runpod answered ${response.status} to ${label}`);
  return response.json().catch(() => null);
}

function readEndpoint(settings) {
  const label = `GET /v2/serverless/${settings.endpointId}`;
  const url = `${settings.apiBase}/v2/serverless/${encodeURIComponent(settings.endpointId)}`;
  return readJson(settings, label, url, { nullWhenNotFound: true });
}

async function readEndpointsNamed(settings, name) {
  const named = [];
  let cursor;
  do {
    const url = new URL(`${settings.apiBase}/v2/serverless`);
    if (cursor) url.searchParams.set("cursor", cursor);
    const label = "GET /v2/serverless";
    const page = await readJson(settings, label, url);
    if (!Array.isArray(page?.endpoints)) throw new DeployError(`Runpod's answer to ${label} has no endpoints`);
    named.push(...page.endpoints.filter((endpoint) => endpoint?.name === name));
    cursor = page.pagination?.hasNextPage ? page.pagination.nextCursor : undefined;
  } while (cursor);
  return named;
}

async function readEnvironmentEndpoints(settings) {
  const label = `the flashAppByName query for ${settings.appName}`;
  const answer = await readJson(settings, label, `${settings.apiBase}/graphql`, {
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: QUERY_FLASH_APP_BY_NAME, variables: { flashAppName: settings.appName } }),
    },
  });
  const problem = answer?.errors?.[0]?.message;
  if (typeof problem === "string") {
    if (problem.toLowerCase().includes("not found")) return [];
    throw new DeployError(`Runpod refused ${label}: ${problem}`);
  }
  const environments = answer?.data?.flashAppByName?.flashEnvironments;
  if (!Array.isArray(environments)) throw new DeployError(`Runpod's answer to ${label} has no flashEnvironments`);
  return environments.find((environment) => environment?.name === settings.environmentName)?.endpoints ?? [];
}

async function refuseEachWayTheDeployReplacesTheEndpoint(settings, refuseUnlessNewEndpointAllowed) {
  const endpoint = await readEndpoint(settings);
  if (endpoint === null) {
    refuseUnlessNewEndpointAllowed(
      `Runpod has no Endpoint with the id ${settings.endpointId} (RUNPOD_ENDPOINT_ID); a deploy would create a new one that the web app doesn't use`,
    );
  } else if (endpoint.name !== settings.endpointName) {
    refuseUnlessNewEndpointAllowed(
      `the Endpoint ${settings.endpointId} is named ${JSON.stringify(endpoint.name)}, but the code names ${JSON.stringify(settings.endpointName)}; a deploy would replace it with a new Endpoint`,
    );
  }
  const endpoints = await readEnvironmentEndpoints(settings);
  const where = `the App's flash environment ${settings.appName}/${settings.environmentName}`;
  const unnamed = endpoints.filter((candidate) => candidate.name !== settings.endpointName);
  if (unnamed.length) {
    const list = unnamed.map((candidate) => `${JSON.stringify(candidate.name)} (${candidate.id})`).join(", ");
    refuseUnlessNewEndpointAllowed(`${where} holds Endpoints the code doesn't name: ${list}; a deploy would delete them`);
  }
  if (!endpoints.some((candidate) => candidate.id === settings.endpointId)) {
    refuseUnlessNewEndpointAllowed(
      `the Endpoint ${settings.endpointId} isn't in ${where}; a deploy would create a second Endpoint named ${JSON.stringify(settings.endpointName)} that the web app doesn't use`,
    );
  }
}

function redact(text, secrets) {
  return secrets.reduce((redacted, secret) => redacted.split(secret).join("***"), text);
}

function runRp(settings, args) {
  const [command, ...prefix] = settings.rpCommand;
  const rpEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !NOT_FOR_RP.includes(name)));
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...args], {
      cwd: settings.workerFolder,
      env: { ...rpEnvironment, RUNPOD_RUNTIME_TAG: settings.pins.RUNPOD_RUNTIME_TAG },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const passOnWholeLines = () => {
      let pending = "";
      return {
        take(chunk) {
          pending += String(chunk);
          const end = pending.lastIndexOf("\n") + 1;
          process.stderr.write(redact(pending.slice(0, end), settings.secrets));
          pending = pending.slice(end);
        },
        flush() {
          if (pending) process.stderr.write(`${redact(pending, settings.secrets)}\n`);
        },
      };
    };
    const out = passOnWholeLines();
    const err = passOnWholeLines();
    child.stdout.on("data", out.take);
    child.stderr.on("data", err.take);
    child.on("error", (error) => reject(new DeployError(`couldn't start ${command}: ${messageOf(error)}`)));
    child.on("close", (status) => {
      out.flush();
      err.flush();
      resolve(status);
    });
  });
}

async function sha256Of(file) {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

// Follows redirects by hand so the token goes only to the Hugging Face address itself: a
// resolve URL redirects to a signed CDN URL, which needs no token and must not receive it.
async function openAdapterDownload(settings, url, signal) {
  const tokenOrigin = new URL(settings.huggingFaceBase).origin;
  let next = new URL(url);
  for (let hop = 0; hop <= MOST_REDIRECTS; hop += 1) {
    const headers = next.origin === tokenOrigin ? { Authorization: `Bearer ${settings.adapterToken}` } : {};
    const response = await fetch(next, { headers, redirect: "manual", signal });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) return response;
    await response.body?.cancel();
    next = new URL(location, next);
  }
  throw new DeployError(`Hugging Face redirected the adapter file's download more than ${MOST_REDIRECTS} times`);
}

async function fetchAdapter(settings, target) {
  const { file, sha256 } = settings.adapter;
  const url = `${settings.huggingFaceBase}/${settings.adapterRepo}/resolve/main/${encodeURIComponent(file)}`;
  const label = `the adapter file ${file} from the Hugging Face repository ${settings.adapterRepo}`;
  const partial = `${target}.partial`;
  const hash = crypto.createHash("sha256");
  try {
    const signal = AbortSignal.timeout(ADAPTER_DOWNLOAD_TIMEOUT_MS);
    const response = await openAdapterDownload(settings, url, signal);
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new DeployError(`Hugging Face answered ${response.status} to the download of ${label}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const hashing = new Transform({
      transform(chunk, _encoding, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), hashing, fs.createWriteStream(partial), { signal });
  } catch (error) {
    fs.rmSync(partial, { force: true });
    if (error instanceof DeployError) throw error;
    throw new DeployError(`couldn't download ${label}: ${messageOf(error)}`);
  }
  const got = hash.digest("hex");
  if (got !== sha256) {
    fs.rmSync(partial, { force: true });
    throw new DeployError(
      `the download of ${label} has SHA-256 ${got}, not ADAPTER_SHA256 ${sha256} in worker/handler.py; upload the right file to the repository, or pin its SHA-256`,
    );
  }
  fs.renameSync(partial, target);
}

// owner/name, where neither part starts with a dot or holds "..", so the id stays one path in the URL.
function isRepositoryId(id) {
  const parts = id.split("/");
  return parts.length === 2 && parts.every((part) => /^[\w.-]+$/.test(part) && !part.startsWith(".") && !part.includes(".."));
}

async function putAdapterInPlace(settings) {
  const { adapter } = settings;
  if (!adapter.on) return { included: false };
  const target = path.join(settings.workerFolder, "adapters", adapter.file);
  const present = fs.existsSync(target);
  if (present && (await sha256Of(target)) === adapter.sha256) return { included: true, fetched: false };
  const missing = [
    settings.adapterRepo ? null : `the repository variable ${ADAPTER_REPO_VARIABLE}`,
    settings.adapterToken ? null : `the production environment's secret ${ADAPTER_TOKEN_SECRET}`,
  ].filter(Boolean);
  if (missing.length) {
    throw new DeployError(
      `IMAGE_ADAPTER is true in worker/handler.py and adapters/${adapter.file} isn't in the Worker folder, so the deploy fetches it from Hugging Face; set ${missing.join(" and ")}, as worker/README.md says`,
    );
  }
  if (!isRepositoryId(settings.adapterRepo)) {
    throw new DeployError(`${ADAPTER_REPO_VARIABLE} must be a Hugging Face repository id such as owner/name, not ${JSON.stringify(settings.adapterRepo)}`);
  }
  if (present) log(`adapters/${adapter.file} in the Worker folder doesn't have the pinned SHA-256; fetching it to replace it`);
  log(`Fetching the adapter file ${adapter.file} from the Hugging Face repository ${settings.adapterRepo}`);
  await fetchAdapter(settings, target);
  return { included: true, fetched: true, replaced: present };
}

function adapterRow(settings, adapter) {
  if (adapter.included) {
    const replacing = adapter.replaced ? ", replacing a file in the Worker folder whose SHA-256 wasn't the pinned one" : "";
    const where = adapter.fetched ? `fetched from \`${settings.adapterRepo}\`${replacing}` : "already in the Worker folder";
    return `| Paper-cut adapter | included: \`${settings.adapter.file}\`, ${where} |`;
  }
  const why = settings.adapter.declared ? "`IMAGE_ADAPTER` is not `true`" : "the code declares no `IMAGE_ADAPTER`";
  return `| Paper-cut adapter | not included: ${why} |`;
}

function summary(settings, { deployedId, allowed, adapter }) {
  const lines = [
    `## Deploy endpoint: ${settings.dryRun ? "dry run" : "real deploy"}`,
    "",
    "| | |",
    "|---|---|",
    `| Commit | \`${settings.commit}\` |`,
    `| Endpoint | \`${settings.endpointName}\` (\`${deployedId}\`) |`,
    `| Runtime container image tag | \`${settings.pins.RUNPOD_RUNTIME_TAG}\` |`,
    `| \`runpod\` version | \`${settings.pins.RUNPOD_VERSION}\` |`,
    `| Worker's Python | \`${settings.pins.PYTHON_VERSION}\` |`,
    adapterRow(settings, adapter),
    "",
  ];
  if (settings.dryRun) {
    lines.push("Dry run: the upload was built and nothing on Runpod was changed.");
  } else if (deployedId === settings.endpointId) {
    lines.push("Real deploy: the Endpoint was deployed and kept its id.");
  } else {
    lines.push(
      "Real deploy: the Endpoint was deployed with a new id.",
      "",
      `The Endpoint's id changed from \`${settings.endpointId}\` to \`${deployedId}\`. Change the web pod's \`RUNPOD_ENDPOINT_ID\` and the repository variable \`RUNPOD_ENDPOINT_ID\` to \`${deployedId}\`; until then the web app sends Jobs to the old id.`,
    );
  }
  if (allowed.length) lines.push("", ...allowed.map((reason) => `- Allowed by \`allow_new_endpoint\`: ${reason}`));
  lines.push("");
  return lines.join("\n");
}

async function idOfTheOneEndpointNamedInTheCodeAfterDeploy(settings) {
  const ids = (await readEndpointsNamed(settings, settings.endpointName)).map((endpoint) => endpoint.id);
  if (ids.length === 1 && (ids[0] === settings.endpointId || settings.allowNewEndpoint)) return ids[0];
  const found = ids.length ? `has the id ${ids.join(", ")}` : "is missing";
  throw new DeployError(
    `after the deploy, the Endpoint named ${JSON.stringify(settings.endpointName)} ${found}, not ${settings.endpointId} (RUNPOD_ENDPOINT_ID); the web app sends Jobs to an Endpoint that the deploy replaced`,
  );
}

async function deployEndpoint(settings) {
  const adapter = await putAdapterInPlace(settings);
  const allowed = [];
  await refuseEachWayTheDeployReplacesTheEndpoint(settings, (reason) => {
    if (!settings.allowNewEndpoint) throw new DeployError(reason);
    log(`Allowed by ALLOW_NEW_ENDPOINT: ${reason}`);
    allowed.push(reason);
  });
  const flashDeploy = ["flash", "deploy", ...(settings.dryRun ? ["--build-only"] : [])];
  const status = await runRp(settings, [...flashDeploy, "--python-version", settings.pins.PYTHON_VERSION]);
  if (status !== 0) {
    throw new DeployError(`rp ${flashDeploy.join(" ")} exited with status ${status}; its output is above`);
  }
  const deployedId = settings.dryRun ? settings.endpointId : await idOfTheOneEndpointNamedInTheCodeAfterDeploy(settings);
  return summary(settings, { deployedId, allowed, adapter });
}

try {
  const text = await deployEndpoint(settingsFrom(process.env));
  process.stdout.write(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
} catch (error) {
  if (!(error instanceof DeployError)) throw error;
  log(redact(`Deploy endpoint failed: ${error.message}`, secretsIn(process.env)));
  process.exitCode = 1;
}
