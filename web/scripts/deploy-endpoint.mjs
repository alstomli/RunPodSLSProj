import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUEST_TIMEOUT_MS = 30_000;
const FLASH_DEFAULT_ENVIRONMENT = "default";
const RUNPOD_URL_OVERRIDE = "DEPLOY_ENDPOINT_RUNPOD_URL";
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
  };
}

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
    rpCommand: env.RP_COMMAND ? JSON.parse(env.RP_COMMAND) : ["rp"],
    workerFolder,
    pins: readPins(workerFolder),
    ...readWorkerCode(workerFolder),
  };
}

async function askRunpod(settings, label, url, init = {}) {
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

async function readEndpoint(settings) {
  const label = `GET /v2/serverless/${settings.endpointId}`;
  const response = await askRunpod(settings, label, `${settings.apiBase}/v2/serverless/${encodeURIComponent(settings.endpointId)}`);
  const endpoint = response.status === 404 ? null : response.ok ? await response.json().catch(() => null) : undefined;
  if (endpoint === undefined) throw new DeployError(`Runpod answered ${response.status} to ${label}`);
  return endpoint;
}

async function readEndpointsNamed(settings, name) {
  const named = [];
  let cursor;
  do {
    const url = new URL(`${settings.apiBase}/v2/serverless`);
    if (cursor) url.searchParams.set("cursor", cursor);
    const label = "GET /v2/serverless";
    const response = await askRunpod(settings, label, url);
    if (!response.ok) throw new DeployError(`Runpod answered ${response.status} to ${label}`);
    const page = await response.json().catch(() => null);
    if (!Array.isArray(page?.endpoints)) throw new DeployError(`Runpod's answer to ${label} has no endpoints`);
    named.push(...page.endpoints.filter((endpoint) => endpoint?.name === name));
    cursor = page.pagination?.hasNextPage ? page.pagination.nextCursor : undefined;
  } while (cursor);
  return named;
}

async function readEnvironmentEndpoints(settings) {
  const label = `the flashAppByName query for ${settings.appName}`;
  const response = await askRunpod(settings, label, `${settings.apiBase}/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: QUERY_FLASH_APP_BY_NAME, variables: { flashAppName: settings.appName } }),
  });
  if (!response.ok) throw new DeployError(`Runpod answered ${response.status} to ${label}`);
  const answer = await response.json().catch(() => null);
  const problem = answer?.errors?.[0]?.message;
  if (typeof problem === "string") {
    if (problem.toLowerCase().includes("not found")) return [];
    throw new DeployError(`Runpod refused ${label}: ${problem}`);
  }
  const environments = answer?.data?.flashAppByName?.flashEnvironments;
  if (!Array.isArray(environments)) throw new DeployError(`Runpod's answer to ${label} has no flashEnvironments`);
  return environments.find((environment) => environment?.name === settings.environmentName)?.endpoints ?? [];
}

// The guard: calls refuse(reason) for each way the deploy would delete or replace the Endpoint the
// web app uses. refuse throws unless allow_new_endpoint is on.
async function guard(settings, refuse) {
  const endpoint = await readEndpoint(settings);
  if (endpoint === null) {
    refuse(
      `Runpod has no Endpoint with the id ${settings.endpointId} (RUNPOD_ENDPOINT_ID); a deploy would create a new one that the web app doesn't use`,
    );
  } else if (endpoint.name !== settings.endpointName) {
    refuse(
      `the Endpoint ${settings.endpointId} is named ${JSON.stringify(endpoint.name)}, but the code names ${JSON.stringify(settings.endpointName)}; a deploy would replace it with a new Endpoint`,
    );
  }
  const endpoints = await readEnvironmentEndpoints(settings);
  const where = `the App's flash environment ${settings.appName}/${settings.environmentName}`;
  const unnamed = endpoints.filter((candidate) => candidate.name !== settings.endpointName);
  if (unnamed.length) {
    const list = unnamed.map((candidate) => `${JSON.stringify(candidate.name)} (${candidate.id})`).join(", ");
    refuse(`${where} holds Endpoints the code doesn't name: ${list}; a deploy would delete them`);
  }
  if (!endpoints.some((candidate) => candidate.id === settings.endpointId)) {
    refuse(
      `the Endpoint ${settings.endpointId} isn't in ${where}; a deploy would create a second Endpoint named ${JSON.stringify(settings.endpointName)} that the web app doesn't use`,
    );
  }
}

function redact(text, settings) {
  return text.split(settings.apiKey).join("***");
}

function runRp(settings, args) {
  const [command, ...prefix] = settings.rpCommand;
  const rpEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== RUNPOD_URL_OVERRIDE));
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
          process.stderr.write(redact(pending.slice(0, end), settings));
          pending = pending.slice(end);
        },
        flush() {
          if (pending) process.stderr.write(`${redact(pending, settings)}\n`);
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

function summary(settings, { deployedId, allowed }) {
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

// After a real deploy: the id of the one Endpoint named ENDPOINT_NAME. Without allow_new_endpoint
// it must be RUNPOD_ENDPOINT_ID; with it, that single Endpoint is the one the deploy made.
async function idAfterDeploy(settings) {
  const ids = (await readEndpointsNamed(settings, settings.endpointName)).map((endpoint) => endpoint.id);
  if (ids.length === 1 && (ids[0] === settings.endpointId || settings.allowNewEndpoint)) return ids[0];
  const found = ids.length ? `has the id ${ids.join(", ")}` : "is missing";
  throw new DeployError(
    `after the deploy, the Endpoint named ${JSON.stringify(settings.endpointName)} ${found}, not ${settings.endpointId} (RUNPOD_ENDPOINT_ID); the web app sends Jobs to an Endpoint that the deploy replaced`,
  );
}

async function deployEndpoint(settings) {
  const allowed = [];
  await guard(settings, (reason) => {
    if (!settings.allowNewEndpoint) throw new DeployError(reason);
    log(`Allowed by ALLOW_NEW_ENDPOINT: ${reason}`);
    allowed.push(reason);
  });
  const args = ["flash", "deploy", ...(settings.dryRun ? ["--build-only"] : []), "--python-version", settings.pins.PYTHON_VERSION];
  const status = await runRp(settings, args);
  if (status !== 0) {
    const command = ["rp", "flash", "deploy", ...(settings.dryRun ? ["--build-only"] : [])].join(" ");
    throw new DeployError(`${command} exited with status ${status}; its output is above`);
  }
  const deployedId = settings.dryRun ? settings.endpointId : await idAfterDeploy(settings);
  return summary(settings, { deployedId, allowed });
}

try {
  const text = await deployEndpoint(settingsFrom(process.env));
  process.stdout.write(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
} catch (error) {
  if (!(error instanceof DeployError)) throw error;
  log(`Deploy endpoint failed: ${error.message}`);
  process.exitCode = 1;
}
