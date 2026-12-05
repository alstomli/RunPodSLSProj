import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { createUser, serviceSupabase } from "./app";
import { FakeRunpod } from "./fake-runpod";

const ID = "00000000-0000-4000-8000-000000000000";

// The test server has a Video Endpoint, so these call the Video routes and the follower in this process,
// with the configuration read again without one.
describe("with no Video Endpoint configured", () => {
  let videoEndpoint: FakeRunpod;

  beforeEach(async () => {
    videoEndpoint = await FakeRunpod.start(inject("videoRunpodPort"));
    vi.stubEnv("RUNPOD_VIDEO_ENDPOINT_ID", "");
    vi.resetModules();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    await videoEndpoint.close();
  });

  const request = (path: string, init?: { method: string; body: string }) => new NextRequest(`http://localhost${path}`, init);
  const params = { params: Promise.resolve({ id: ID }) };

  it("every Video route answers that Videos are off", async () => {
    const answers = [
      await (await import("@/app/api/videos/route")).POST(
        request("/api/videos", { method: "POST", body: JSON.stringify({ sourceImageId: ID, prompt: "move" }) }),
      ),
      await (await import("@/app/api/videos/current/route")).GET(request("/api/videos/current")),
      await (await import("@/app/api/videos/[id]/route")).GET(request(`/api/videos/${ID}`), params),
      await (await import("@/app/api/videos/[id]/file/route")).GET(request(`/api/videos/${ID}/file`), params),
      await (await import("@/app/api/videos/[id]/cancel/route")).POST(
        request(`/api/videos/${ID}/cancel`, { method: "POST", body: "{}" }),
        params,
      ),
    ];

    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(await answer.json()).toEqual({ error: "Videos are off on this site.", videosOff: true });
    }
    expect(videoEndpoint.requests).toEqual([]);
  });

  it("the follower leaves Videos alone and asks nothing of Runpod", async () => {
    const user = await createUser();
    const service = serviceSupabase();
    const inserted = await service
      .from("videos")
      .insert({ user_id: user.id, runpod_job_id: `job-off-${user.id}`, status: "in_queue", prompt: "x", seed: 1 });
    expect(inserted.error).toBeNull();
    videoEndpoint.script({});

    const { processPendingJobs } = await import("@/lib/follower");
    await processPendingJobs({ userId: user.id });

    expect(videoEndpoint.requests).toEqual([]);
    await service.from("videos").delete().eq("user_id", user.id);
  });
});
