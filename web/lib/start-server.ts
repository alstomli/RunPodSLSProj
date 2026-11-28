import "server-only";
import { config } from "./config";
import { startJobFollower } from "./follower";
import { publishJobLimits } from "./limits";
import { startMetrics, stopMetrics } from "./metrics";
import { errorMessage } from "./utils/unknown";

export async function startServer() {
  failAtBootIfMisconfigured();
  const { jobLimits, jobFollowerTimer } = config();
  try {
    await publishJobLimits(jobLimits);
    startMetrics();
  } catch (error) {
    console.error(`Can't start: ${errorMessage(error)}`);
    process.exit(1);
  }
  if (process.env.NEXT_MANUAL_SIG_HANDLE) exitAfterTheLastPushWhenStopped();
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

const EXIT_CODE_AFTER = { SIGINT: 130, SIGTERM: 143 } as const;

function exitAfterTheLastPushWhenStopped() {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void stopMetrics().finally(() => process.exit(EXIT_CODE_AFTER[signal]));
    });
  }
}
