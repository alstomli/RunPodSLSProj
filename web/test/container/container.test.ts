import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { promisify } from "node:util";
import { describe, expect, inject, it } from "vitest";
import { METRICS } from "@/lib/metrics";
import { appUrl, Browser, createUser } from "../app";
import { FakeGrafana, TEST_GRAFANA } from "../fake-grafana";
import { freePort } from "../global-setup";

const image = inject("image");

function docker(...args: string[]) {
  return spawnSync("docker", args, { encoding: "utf8", timeout: 60_000 });
}

function dockerWhileTheFakesAnswer(...args: string[]) {
  return promisify(execFile)("docker", args, { encoding: "utf8", timeout: 60_000 });
}

function fromContainer(url: string) {
  return url.replace("//127.0.0.1", "//host.docker.internal");
}

const DOCKER_KILLS_AFTER_SECONDS = 20;

async function runpodWhereOnlyOneJobIsKnown() {
  const jobId = `job-container-${randomUUID()}`;
  const server = http.createServer((req, res) => {
    req.resume();
    const status = req.url === "/run" ? "IN_QUEUE" : req.url === `/status/${jobId}` ? "CANCELLED" : null;
    if (status === null) {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: jobId, status }));
  });
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The container's fake Runpod isn't listening on a TCP port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("the container", () => {
  it("serves the sign-in page with its scripts", async () => {
    const response = await new Browser().get("/sign-in");

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Sign in");
    const script = html.match(/src="(\/_next\/static\/[^"]+\.js)"/)?.[1];
    expect(script, "a script from /_next/static").toBeTruthy();
    expect((await fetch(`${appUrl}${script}`)).status).toBe(200);
  });

  it("tells shared caches, such as the Cloudflare in front of a Runpod pod, not to store pages", async () => {
    const user = await createUser();
    const signedIn = new Browser();
    await signedIn.signIn(user);
    const pages = [
      ["/sign-in", new Browser()],
      ["/sign-up", new Browser()],
      ["/", signedIn],
    ] as const;

    for (const [path, browser] of pages) {
      const response = await browser.get(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("cache-control"), path).toBe("private, no-store");
    }
  });

  it("sends a visitor who isn't signed in from the main page to sign-in", async () => {
    const response = await new Browser().get("/");

    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location")!, appUrl).pathname).toBe("/sign-in");
  });

  it("signs a User in against Supabase", async () => {
    const user = await createUser();
    const browser = new Browser();

    await browser.signIn(user);

    const me = await browser.get("/api/me");
    expect(me.status).toBe(200);
    expect((await me.json()).user.email).toBe(user.email);
  });
});

describe("a container with the Grafana Cloud variables", () => {
  const containerEnv = inject("containerEnv");
  const envFlags = (env: Record<string, string>) => Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]);

  it("refuses to start with only one of them, naming the missing one", () => {
    const run = docker("run", "--rm", ...envFlags({ ...containerEnv, OTEL_EXPORTER_OTLP_ENDPOINT: "http://host.docker.internal:9/otlp" }), image);

    expect(run.status).not.toBe(0);
    expect(run.stdout + run.stderr).toContain("Can't start: Missing environment variable(s): OTEL_EXPORTER_OTLP_HEADERS");
  });

  async function startContainer(env: Record<string, string>) {
    const port = await freePort();
    const run = await dockerWhileTheFakesAnswer(
      "run", "--detach",
      "--publish", `127.0.0.1:${port}:3000`,
      "--add-host", "host.docker.internal:host-gateway",
      ...envFlags(env),
      image,
    );
    const container = run.stdout.trim();
    const url = `http://127.0.0.1:${port}`;
    try {
      await expect.poll(async () => (await fetch(`${url}/sign-in`).catch(() => null))?.status, { timeout: 30_000 }).toBe(200);
    } catch (error) {
      docker("rm", "--force", container);
      throw error;
    }
    return { container, url };
  }

  it("pushes a finished Job when stopped cleanly, long before the one-minute interval, and exits with the code for SIGTERM", async () => {
    const grafana = await FakeGrafana.start({ host: "0.0.0.0" });
    const runpod = await runpodWhereOnlyOneJobIsKnown();
    const containers: string[] = [];
    try {
      const withThisRunpod = { ...containerEnv, RUNPOD_API_BASE: fromContainer(runpod.url) };
      const sender = await startContainer({ ...withThisRunpod, JOB_FOLLOWER: "off" });
      containers.push(sender.container);
      const user = await createUser();
      const sending = new Browser(sender.url);
      await sending.signIn(user);
      const created = await sending.post("/api/jobs", { prompt: "a lighthouse" });
      expect(created.status).toBe(201);
      const job = await created.json();
      docker("rm", "--force", sender.container);

      const follower = await startContainer({
        ...withThisRunpod,
        JOB_FOLLOWER: "on",
        OTEL_EXPORTER_OTLP_ENDPOINT: fromContainer(grafana.endpoint),
        OTEL_EXPORTER_OTLP_HEADERS: `Authorization=${encodeURIComponent(TEST_GRAFANA.authorization)}`,
      });
      containers.push(follower.container);
      const browser = new Browser(follower.url);
      await browser.signIn(user);
      await expect
        .poll(async () => (await (await browser.get(`/api/jobs/${job.id}`)).json()).status, {
          timeout: 30_000,
          message: "the follower's first run takes the newest Jobs first, so other runs' leftover Jobs don't hold this one up",
        })
        .toBe("cancelled");
      expect(grafana.pushes, "nothing is pushed before the first interval ends").toEqual([]);

      const stopping = Date.now();
      await dockerWhileTheFakesAnswer("stop", "--time", String(DOCKER_KILLS_AFTER_SECONDS), follower.container);

      expect(grafana.counter(METRICS.jobsFinished.name, { "user.id": user.id, outcome: "cancelled" })).toBe(1);
      expect(grafana.refused, "pushes without the right credentials or path").toEqual([]);
      expect(Date.now() - stopping, "stopped by its own handler, not killed by Docker").toBeLessThan(DOCKER_KILLS_AFTER_SECONDS * 1000);
      const exit = await dockerWhileTheFakesAnswer("inspect", "--format", "{{.State.ExitCode}}", follower.container);
      expect(exit.stdout.trim()).toBe("143");
    } finally {
      for (const container of containers) docker("rm", "--force", container);
      await grafana.close();
      await runpod.close();
    }
  });
});

describe("the image", () => {
  it("holds no configuration: without environment variables the server refuses to start", () => {
    const run = docker("run", "--rm", image);

    expect(run.status).not.toBe(0);
    expect(run.stdout + run.stderr).toContain("Missing environment variable(s): SUPABASE_URL");
  });

  it("sets no Supabase or Runpod variables and contains no .env files", () => {
    const inspect = docker("image", "inspect", "--format", "{{json .Config.Env}}", image);
    expect(inspect.status).toBe(0);
    const env: string[] = JSON.parse(inspect.stdout);
    expect(env.filter((line) => /^(SUPABASE|RUNPOD)_/.test(line))).toEqual([]);

    const find = docker("run", "--rm", "--entrypoint", "find", image, "/app", "-name", ".env*");
    expect(find.status).toBe(0);
    expect(find.stdout.trim()).toBe("");
  });
});
