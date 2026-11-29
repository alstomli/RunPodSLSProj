import fs from "node:fs";

const MILLISECONDS_PER_SECOND = 1000;
const REQUEST_TIMEOUT_MS = 30 * MILLISECONDS_PER_SECOND;
const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/;
const DOCKER_HUB_HOST_PREFIX = /^docker\.io\//;
const MANIFEST_MEDIA_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];
const PAGE_THE_APP_SERVES_TO_SIGNED_OUT_VISITORS = "/sign-in";

class DeployError extends Error {}

function millisecondsFrom(env, name, fallback) {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new DeployError(`${name} must be a number of milliseconds, not "${value}"`);
  return parsed;
}

function parseImageReference(image) {
  const name = image.slice(image.lastIndexOf("/") + 1);
  const tagStart = name.includes(":") ? image.lastIndexOf(":") : image.length;
  return {
    repository: image.slice(0, tagStart).replace(DOCKER_HUB_HOST_PREFIX, ""),
    tag: tagStart < image.length ? image.slice(tagStart + 1) : undefined,
  };
}

const withoutTrailingSlashes = (url) => url.replace(/\/+$/, "");

function settingsFrom(env) {
  const missing = ["RUNPOD_DEPLOY_API_KEY", "RUNPOD_WEB_POD_ID", "IMAGE"].filter((name) => !env[name]);
  if (missing.length) throw new DeployError(`missing ${missing.join(", ")}`);
  const podId = env.RUNPOD_WEB_POD_ID;
  const { repository, tag } = parseImageReference(env.IMAGE);
  if (!FULL_COMMIT_SHA.test(tag ?? "")) {
    throw new DeployError(`the tag ${JSON.stringify(tag ?? "")} isn't a full commit SHA (40 lowercase hex characters)`);
  }
  return {
    apiKey: env.RUNPOD_DEPLOY_API_KEY,
    podId,
    image: env.IMAGE,
    repository,
    tag,
    dryRun: env.DRY_RUN === "true",
    apiBase: withoutTrailingSlashes(env.RUNPOD_PODS_API_BASE || "https://api.runpod.io/v2"),
    dockerAuthBase: withoutTrailingSlashes(env.DOCKER_AUTH_BASE || "https://auth.docker.io"),
    dockerRegistryBase: withoutTrailingSlashes(env.DOCKER_REGISTRY_BASE || "https://registry-1.docker.io"),
    siteUrl: withoutTrailingSlashes(env.WEB_SITE_URL || `https://${podId}-3000.proxy.runpod.net`),
    pollMs: millisecondsFrom(env, "DEPLOY_POLL_INTERVAL_MS", 5 * MILLISECONDS_PER_SECOND),
    startLimitMs: millisecondsFrom(env, "DEPLOY_START_LIMIT_MS", 10 * 60 * MILLISECONDS_PER_SECOND),
    healthLimitMs: millisecondsFrom(env, "DEPLOY_HEALTH_LIMIT_MS", 5 * 60 * MILLISECONDS_PER_SECOND),
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const log = (line) => process.stderr.write(`${line}\n`);

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

async function request(service, label, url, init) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    throw new DeployError(`${service} didn't answer ${label}: ${messageOf(error)}`);
  }
}

async function askRunpodForPod(settings, method, body) {
  const label = `${method} /pods/${settings.podId}`;
  const response = await request("Runpod", label, `${settings.apiBase}/pods/${encodeURIComponent(settings.podId)}`, {
    method,
    headers: {
      Authorization: `Bearer ${settings.apiKey}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new DeployError(`Runpod answered ${response.status} to ${label}`);
  const pod = await response.json().catch(() => null);
  if (typeof pod?.image !== "string" || typeof pod?.status !== "string") {
    throw new DeployError(`Runpod's answer to ${label} has no image or status`);
  }
  return pod;
}

async function fetchAnonymousPullToken(settings) {
  const label = "the pull token request";
  const scope = encodeURIComponent(`repository:${settings.repository}:pull`);
  const response = await request("Docker Hub", label, `${settings.dockerAuthBase}/token?service=registry.docker.io&scope=${scope}`, {
    method: "GET",
  });
  if (!response.ok) throw new DeployError(`Docker Hub answered ${response.status} to ${label}`);
  const { token } = (await response.json().catch(() => null)) ?? {};
  if (typeof token !== "string") throw new DeployError(`Docker Hub's answer to ${label} has no token`);
  return token;
}

async function checkImageIsPublished(settings) {
  const token = await fetchAnonymousPullToken(settings);
  const label = `the manifest request for ${settings.image}`;
  const manifest = await request(
    "Docker Hub",
    label,
    `${settings.dockerRegistryBase}/v2/${settings.repository}/manifests/${encodeURIComponent(settings.tag)}`,
    { method: "HEAD", headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_MEDIA_TYPES.join(", ") } },
  );
  if (manifest.status === 404) throw new DeployError(`Docker Hub has no image ${settings.image}; publish it or give another tag`);
  if (!manifest.ok) throw new DeployError(`Docker Hub answered ${manifest.status} to ${label}`);
}

function startedAfter(pod, startedBeforeChange) {
  const started = Date.parse(pod.startedAt ?? "");
  const before = Date.parse(startedBeforeChange ?? "");
  return Number.isFinite(started) && (!Number.isFinite(before) || started > before);
}

function runsNewContainer(pod, settings, startedBeforeChange) {
  return pod.image === settings.image && pod.status === "RUNNING" && startedAfter(pod, startedBeforeChange);
}

function describeState(pod, startedBeforeChange) {
  return pod.status === "RUNNING" && !startedAfter(pod, startedBeforeChange)
    ? `${pod.status} on the container started at ${pod.startedAt}`
    : pod.status;
}

async function waitUntilNewContainerRuns(settings, startedBeforeChange) {
  const deadline = Date.now() + settings.startLimitMs;
  for (;;) {
    const pod = await askRunpodForPod(settings, "GET");
    if (runsNewContainer(pod, settings, startedBeforeChange)) return;
    if (pod.status === "ERROR") throw new DeployError("the pod reached ERROR after its image was changed; see its logs in the Runpod console");
    const state = describeState(pod, startedBeforeChange);
    if (Date.now() >= deadline) {
      throw new DeployError(`the pod wasn't RUNNING within ${settings.startLimitMs / MILLISECONDS_PER_SECOND} s (last status ${state})`);
    }
    log(`The pod is ${state}; waiting.`);
    await wait(settings.pollMs);
  }
}

async function waitUntilAppAnswers(settings) {
  const page = `${settings.siteUrl}${PAGE_THE_APP_SERVES_TO_SIGNED_OUT_VISITORS}`;
  const deadline = Date.now() + settings.healthLimitMs;
  for (;;) {
    const answer = await fetch(page, { redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).then(
      (response) => String(response.status),
      messageOf,
    );
    if (answer === "200") return;
    if (Date.now() >= deadline) {
      throw new DeployError(`${page} didn't answer 200 within ${settings.healthLimitMs / MILLISECONDS_PER_SECOND} s (last answer ${answer})`);
    }
    log(`${page} answered ${answer}; waiting.`);
    await wait(settings.pollMs);
  }
}

function summary({ heading, replaced, deployed, note }) {
  const rollBack = parseImageReference(replaced).tag;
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
  await checkImageIsPublished(settings);
  const pod = await askRunpodForPod(settings, "GET");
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
  await askRunpodForPod(settings, "PATCH", { image: settings.image });
  await waitUntilNewContainerRuns(settings, pod.startedAt);
  await waitUntilAppAnswers(settings);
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
