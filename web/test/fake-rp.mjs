import fs from "node:fs";

const record = {
  args: process.argv.slice(2),
  cwd: process.cwd(),
  runtimeTag: process.env.RUNPOD_RUNTIME_TAG,
  apiKey: process.env.RUNPOD_API_KEY,
  runpodUrlOverride: process.env.DEPLOY_ENDPOINT_RUNPOD_URL,
  huggingFaceUrlOverride: process.env.DEPLOY_ENDPOINT_HUGGING_FACE_URL,
  hfToken: process.env.HF_JIANZHI_LORA_TOKEN,
  adapterFiles: fs.existsSync("adapters") ? fs.readdirSync("adapters") : [],
};
fs.appendFileSync(process.env.FAKE_RP_RECORD, `${JSON.stringify(record)}\n`);
const isRealDeploy = !record.args.includes("--build-only");
if (process.env.FAKE_RP_DEPLOYS_TO && isRealDeploy) {
  await fetch(`${process.env.FAKE_RP_DEPLOYS_TO}/fake/flash-deploy`, { method: "POST" });
}
process.stdout.write(process.env.FAKE_RP_STDOUT ?? "");
process.stderr.write(process.env.FAKE_RP_STDERR ?? "");
process.exitCode = Number(process.env.FAKE_RP_EXIT ?? "0");
