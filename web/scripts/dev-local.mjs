import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startDemoRunpod } from "./demo-runpod.mjs";
import { GRAFANA_CLOUD_VARIABLES } from "./grafana-cloud-variables.mjs";
import { LOCAL_SITE_LIMIT } from "./local-site-limit.mjs";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const database = path.resolve(web, "..", "database");
const supabaseCli = path.join(web, "node_modules/supabase/dist/supabase.js");
const args = process.argv.slice(2);
const prod = args.includes("--prod");
const portIndex = args.indexOf("--port");
const port = portIndex >= 0 ? args[portIndex + 1] : "3000";
const fakeRunpod = args.includes("--fake-runpod");
const UNREACHABLE_RUNPOD = "http://127.0.0.1:9";

const status = spawnSync(process.execPath, [supabaseCli, "--workdir", database, "status", "-o", "env"], {
  cwd: web,
  encoding: "utf8",
});
const stack = {};
for (const line of status.stdout.split(/\r?\n/)) {
  const match = line.match(/^([A-Z_]+)="?(.*?)"?$/);
  if (match) stack[match[1]] = match[2];
}
if (!stack.API_URL) {
  console.error("The local Supabase stack isn't running. Start it with: npm run supabase -- start");
  process.exit(1);
}

const env = {
  ...process.env,
  SUPABASE_URL: stack.API_URL,
  SUPABASE_ANON_KEY: stack.ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: stack.SERVICE_ROLE_KEY,
  RUNPOD_API_KEY: "local-dev",
  RUNPOD_ENDPOINT_ID: "local-dev",
  RUNPOD_API_BASE: fakeRunpod ? (await startDemoRunpod()).url : UNREACHABLE_RUNPOD,
  SITE_LIMIT: process.env.SITE_LIMIT ?? String(LOCAL_SITE_LIMIT),
  SITE_VIDEO_LIMIT: process.env.SITE_VIDEO_LIMIT ?? String(LOCAL_SITE_LIMIT),
};
if (fakeRunpod) {
  env.RUNPOD_VIDEO_API_KEY = "local-dev";
  env.RUNPOD_VIDEO_ENDPOINT_ID = "local-dev-video";
  env.RUNPOD_VIDEO_API_BASE = (await startDemoRunpod()).url;
} else {
  delete env.RUNPOD_VIDEO_ENDPOINT_ID;
}
for (const name of GRAFANA_CLOUD_VARIABLES) delete env[name];

const command = prod
  ? [path.join(web, ".next/standalone/server.js")]
  : [path.join(web, "node_modules/next/dist/bin/next"), "dev", "--port", port];
if (prod) {
  fs.cpSync(path.join(web, ".next/static"), path.join(web, ".next/standalone/.next/static"), { recursive: true });
  env.PORT = port;
  env.HOSTNAME = "127.0.0.1";
}
console.log(`App: http://127.0.0.1:${port} (Supabase ${env.SUPABASE_URL}, Runpod ${env.RUNPOD_API_BASE})`);
const child = spawn(process.execPath, command, { cwd: web, env, stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
