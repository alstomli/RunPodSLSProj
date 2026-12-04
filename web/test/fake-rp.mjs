import fs from "node:fs";

const record = {
  args: process.argv.slice(2),
  cwd: process.cwd(),
  runtimeTag: process.env.RUNPOD_RUNTIME_TAG,
  apiKey: process.env.RUNPOD_API_KEY,
};
fs.appendFileSync(process.env.FAKE_RP_RECORD, `${JSON.stringify(record)}\n`);
process.stdout.write(process.env.FAKE_RP_STDOUT ?? "");
process.stderr.write(process.env.FAKE_RP_STDERR ?? "");
process.exitCode = Number(process.env.FAKE_RP_EXIT ?? "0");
