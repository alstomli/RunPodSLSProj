import fs from "node:fs";

const record = {
  args: process.argv.slice(2),
  cwd: process.cwd(),
  runtimeTag: process.env.RUNPOD_RUNTIME_TAG,
  apiKey: process.env.RUNPOD_API_KEY,
  runpodUrlOverride: process.env.DEPLOY_ENDPOINT_RUNPOD_URL,
};
fs.appendFileSync(process.env.FAKE_RP_RECORD, `${JSON.stringify(record)}\n`);
// A real deploy (no --build-only) changes Runpod's Endpoints; tell the fake Runpod it happened.
if (process.env.FAKE_RP_DEPLOYS_TO && !record.args.includes("--build-only")) {
  await fetch(`${process.env.FAKE_RP_DEPLOYS_TO}/fake/flash-deploy`, { method: "POST" });
}
process.stdout.write(process.env.FAKE_RP_STDOUT ?? "");
process.stderr.write(process.env.FAKE_RP_STDERR ?? "");
process.exitCode = Number(process.env.FAKE_RP_EXIT ?? "0");
