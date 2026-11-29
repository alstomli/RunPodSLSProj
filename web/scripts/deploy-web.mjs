// Deploy web: points the web pod at one image through Runpod's REST v2 pods API.
// The Deploy web workflow runs it; the tests run it against a fake pods API. Run it as
//   node scripts/deploy-web.mjs
// with RUNPOD_DEPLOY_API_KEY, RUNPOD_WEB_POD_ID, IMAGE (the full image reference) and DRY_RUN ("true" or "false").
// Before the pod is touched, the tag of IMAGE must be a full commit SHA, and Docker Hub must have an image with it (checked anonymously, since the repository is public).
// RUNPOD_PODS_API_BASE, DOCKER_AUTH_BASE, DOCKER_REGISTRY_BASE, WEB_SITE_URL and the DEPLOY_*_MS timings are overridable for tests.
// The summary goes to stdout as Markdown, and also to $GITHUB_STEP_SUMMARY when that is set. Progress goes to stderr.
import fs from "node:fs";

const MILLISECONDS_PER_SECOND = 1000;
const REQUEST_TIMEOUT_MS = 30 * MILLISECONDS_PER_SECOND;

class DeployError extends Error {}

function number(env, name, fallback) {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new DeployError(`${name} must be a number of milliseconds, not "${value}"`);
  return parsed;
}

function settingsFrom(env) {
  const missing = ["RUNPOD_DEPLOY_API_KEY", "RUNPOD_WEB_POD_ID", "IMAGE"].filter((name) => !env[name]);
  if (missing.length) throw new DeployError(`missing ${missing.join(", ")}`);
  const podId = env.RUNPOD_WEB_POD_ID;
  const tag = tagOf(env.IMAGE);
  if (!/^[0-9a-f]{40}$/.test(tag ?? "")) {
    throw new DeployError(`the tag ${JSON.stringify(tag ?? "")} isn't a full commit SHA (40 lowercase hex characters)`);
  }
  return {
    apiKey: env.RUNPOD_DEPLOY_API_KEY,
    podId,
    image: env.IMAGE,
    tag,
    dryRun: env.DRY_RUN === "true",
    apiBase: (env.RUNPOD_PODS_API_BASE || "https://api.runpod.io/v2").replace(/\/+$/, ""),
    dockerAuthBase: (env.DOCKER_AUTH_BASE || "https://auth.docker.io").replace(/\/+$/, ""),
    dockerRegistryBase: (env.DOCKER_REGISTRY_BASE || "https://registry-1.docker.io").replace(/\/+$/, ""),
    siteUrl: (env.WEB_SITE_URL || `https://${podId}-3000.proxy.runpod.net`).replace(/\/+$/, ""),
    pollMs: number(env, "DEPLOY_POLL_INTERVAL_MS", 5 * MILLISECONDS_PER_SECOND),
    startLimitMs: number(env, "DEPLOY_START_LIMIT_MS", 10 * 60 * MILLISECONDS_PER_SECOND),
    healthLimitMs: number(env, "DEPLOY_HEALTH_LIMIT_MS", 5 * 60 * MILLISECONDS_PER_SECOND),
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const log = (line) => process.stderr.write(`${line}\n`);

async function pods(settings, method, body) {
  const label = `${method} /pods/${settings.podId}`;
  let response;
  try {
    response = await fetch(`${settings.apiBase}/pods/${encodeURIComponent(settings.podId)}`, {
      method,
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new DeployError(`Runpod didn't answer ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new DeployError(`Runpod answered ${response.status} to ${label}`);
  const pod = await response.json().catch(() => null);
  if (typeof pod?.image !== "string" || typeof pod?.status !== "string") {
    throw new DeployError(`Runpod's answer to ${label} has no image or status`);
  }
  return pod;
}

async function dockerHub(label, url, headers, method) {
  let response;
  try {
    response = await fetch(url, { method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    throw new DeployError(`Docker Hub didn't answer ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return response;
}

// An anonymous manifest lookup: ask for a pull token without credentials, then ask for the manifest with that tag.
async function checkImageExists(settings) {
  const withoutHost = settings.image.replace(/^docker\.io\//, "");
  const repository = withoutHost.slice(0, withoutHost.lastIndexOf(":"));
  const tokenLabel = "the pull token request";
  const tokenUrl = `${settings.dockerAuthBase}/token?service=registry.docker.io&scope=${encodeURIComponent(`repository:${repository}:pull`)}`;
  const tokenResponse = await dockerHub(tokenLabel, tokenUrl, {}, "GET");
  if (!tokenResponse.ok) throw new DeployError(`Docker Hub answered ${tokenResponse.status} to ${tokenLabel}`);
  const { token } = (await tokenResponse.json().catch(() => null)) ?? {};
  if (typeof token !== "string") throw new DeployError(`Docker Hub's answer to ${tokenLabel} has no token`);

  const manifestLabel = `the manifest request for ${settings.image}`;
  const manifest = await dockerHub(
    manifestLabel,
    `${settings.dockerRegistryBase}/v2/${repository}/manifests/${encodeURIComponent(settings.tag)}`,
    {
      Authorization: `Bearer ${token}`,
      Accept: [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
      ].join(", "),
    },
    "HEAD",
  );
  if (manifest.status === 404) throw new DeployError(`Docker Hub has no image ${settings.image}; publish it or give another tag`);
  if (!manifest.ok) throw new DeployError(`Docker Hub answered ${manifest.status} to ${manifestLabel}`);
}

async function waitUntilRunning(settings) {
  const deadline = Date.now() + settings.startLimitMs;
  for (;;) {
    const pod = await pods(settings, "GET");
    if (pod.status === "RUNNING") return;
    if (pod.status === "ERROR") throw new DeployError("the pod reached ERROR after its image was changed; see its logs in the Runpod console");
    if (Date.now() >= deadline) {
      throw new DeployError(`the pod wasn't RUNNING within ${settings.startLimitMs / MILLISECONDS_PER_SECOND} s (last status ${pod.status})`);
    }
    log(`The pod is ${pod.status}; waiting.`);
    await wait(settings.pollMs);
  }
}

// The sign-in page answers 200 to a signed-out visitor without redirecting, so a 200 means the app itself answered.
async function waitUntilSiteAnswers(settings) {
  const page = `${settings.siteUrl}/sign-in`;
  const deadline = Date.now() + settings.healthLimitMs;
  for (;;) {
    const answer = await fetch(page, { redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).then(
      (response) => String(response.status),
      (error) => (error instanceof Error ? error.message : String(error)),
    );
    if (answer === "200") return;
    if (Date.now() >= deadline) {
      throw new DeployError(`${page} didn't answer 200 within ${settings.healthLimitMs / MILLISECONDS_PER_SECOND} s (last answer ${answer})`);
    }
    log(`${page} answered ${answer}; waiting.`);
    await wait(settings.pollMs);
  }
}

function tagOf(image) {
  const name = image.slice(image.lastIndexOf("/") + 1);
  return name.includes(":") ? name.slice(name.lastIndexOf(":") + 1) : undefined;
}

function summary({ heading, replaced, deployed, note }) {
  const rollBack = tagOf(replaced);
  return [
    `## ${heading}`,
    "",
    "| | Image |",
    "|---|---|",
    `| Replaced | \`${replaced}\` |`,
    `| Deployed | \`${deployed}\` |`,
    "",
    ...(note ? [note, ""] : []),
    rollBack ? `To roll back, run Deploy web with the tag \`${rollBack}\`.` : "The replaced image has no tag to roll back to.",
    "",
  ].join("\n");
}

async function deploy(settings) {
  await checkImageExists(settings);
  const pod = await pods(settings, "GET");
  if (pod.status !== "RUNNING") {
    throw new DeployError(`the pod is ${pod.status}, not RUNNING; start it in the Runpod console first`);
  }
  if (pod.image === settings.image) {
    return [`## Deploy web: nothing to do`, "", `The pod already runs \`${settings.image}\`; it was left alone.`, ""].join("\n");
  }
  if (settings.dryRun) {
    return summary({
      heading: "Deploy web: dry run",
      replaced: pod.image,
      deployed: settings.image,
      note: "Dry run: the pod was not changed. A real run would replace the first image with the second.",
    });
  }
  log(`Changing the pod's image from ${pod.image} to ${settings.image}.`);
  await pods(settings, "PATCH", { image: settings.image });
  await waitUntilRunning(settings);
  await waitUntilSiteAnswers(settings);
  return summary({ heading: "Deploy web", replaced: pod.image, deployed: settings.image });
}

try {
  const text = await deploy(settingsFrom(process.env));
  process.stdout.write(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
} catch (error) {
  if (!(error instanceof DeployError)) throw error;
  log(`Deploy web failed: ${error.message}`);
  process.exitCode = 1;
}
