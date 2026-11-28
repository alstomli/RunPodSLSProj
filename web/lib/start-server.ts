import "server-only";
import { config } from "./config";
import { startJobFollower } from "./follower";
import { publishJobLimits } from "./limits";
import { errorMessage } from "./utils/unknown";

export async function startServer() {
  failAtBootIfMisconfigured();
  const { jobLimits, jobFollowerTimer } = config();
  try {
    await publishJobLimits(jobLimits);
  } catch (error) {
    console.error(`Can't start: ${errorMessage(error)}`);
    process.exit(1);
  }
  if (jobFollowerTimer) startJobFollower();
}

function failAtBootIfMisconfigured() {
  try {
    config();
  } catch (error) {
    console.error(`Can't start: ${errorMessage(error)}`);
    process.exit(1);
  }
}
