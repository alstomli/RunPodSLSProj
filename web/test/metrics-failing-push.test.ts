import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { processPendingJobs } from "@/lib/follower";
import { stopMetrics } from "@/lib/metrics";
import { Browser, createUser } from "./app";
import { FakeGrafana } from "./fake-grafana";
import { FakeRunpod, status } from "./fake-runpod";
import { TEST_PUSH_INTERVAL_MS } from "./global-setup";

let runpod: FakeRunpod;
let grafana: FakeGrafana;

beforeAll(async () => {
  runpod = await FakeRunpod.start(inject("runpodPort"));
  grafana = await FakeGrafana.start({ port: inject("grafanaPort") });
});

afterAll(async () => {
  await runpod.close();
  await grafana.close();
});

describe("when Grafana Cloud refuses or can't be reached", () => {
  it("a follower run still finishes its Job, and the failed pushes are logged once, not once per push", async () => {
    grafana.answerWith(400);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);
    runpod.script({ statuses: [status("CANCELLED")] });
    const job = await (await browser.post("/api/jobs", { prompt: "a quiet lake" })).json();

    await processPendingJobs({ userId: user.id });
    await expect
      .poll(() => grafana.refused.filter((push) => push.text.includes("jobs.finished")).length, {
        timeout: 10_000,
        message: "refused pushes from this process; the test server's pushes hold only its gauges",
      })
      .toBeGreaterThanOrEqual(5);

    expect((await (await browser.get(`/api/jobs/${job.id}`)).json()).status).toBe("cancelled");
    const lines = logged.mock.calls.map((call) => String(call[0]));
    logged.mockRestore();
    expect(lines.filter((line) => /^Metrics: /.test(line)), lines.join("\n")).toHaveLength(1);
    expect(lines[0]).toMatch(/Grafana Cloud/);
  });

  it("a clean shutdown gives up on the last push after its time limit", async () => {
    await grafana.close();
    const timeLimitMs = 3 * TEST_PUSH_INTERVAL_MS;
    const started = Date.now();

    await stopMetrics(timeLimitMs);

    expect(Date.now() - started, "an unreachable Grafana Cloud is retried for 4 to 9 seconds without a limit").toBeLessThan(2000);
  });
});
