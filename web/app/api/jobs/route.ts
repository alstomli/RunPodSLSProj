import { randomInt, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { config } from "@/lib/config";
import { IMAGES_TABLE, toImageView, type ImageRow } from "@/lib/images";
import { refusalMessage, storeJobWithinLimits, type LimitCheck } from "@/lib/limits";
import { recordJobRefused } from "@/lib/metrics";
import { runpodClient } from "@/lib/runpod";
import { serviceClient } from "@/lib/service-client";
import { notSignedIn, requestSession } from "@/lib/session";
import { MAX_SEED, validateSettings } from "@/lib/settings";
import { errorMessage } from "@/lib/utils/unknown";

export async function POST(request: NextRequest) {
  const session = await requestSession(request);
  if (!session.user) return session.respond(notSignedIn());

  const input = await request.json().catch(() => null);
  const validation = validateSettings(input);
  if (!validation.ok) {
    return session.respond(
      NextResponse.json({ error: "Some settings aren't valid.", fields: validation.errors }, { status: 400 }),
    );
  }
  const settings = { ...validation.settings, seed: validation.settings.seed ?? randomInt(0, MAX_SEED + 1) };
  const id = randomUUID();
  const couldNotSave = () =>
    session.respond(NextResponse.json({ error: "Couldn't save the Job. Try again." }, { status: 500 }));

  const { jobLimits } = config();
  let check: LimitCheck;
  try {
    check = await storeJobWithinLimits(session.supabase, { id, ...settings }, jobLimits);
  } catch (error) {
    console.error(`Couldn't store Image ${id}: ${errorMessage(error)}`);
    return couldNotSave();
  }
  if (!check.allowed) {
    recordJobRefused("image", session.user.id, check.limit);
    return session.respond(
      NextResponse.json(
        { error: refusalMessage(check.limit, jobLimits), limit: check.limit, retryAt: check.retryAt },
        { status: 429 },
      ),
    );
  }

  const stillUnsent = (client: SupabaseClient, changes: Partial<ImageRow>) =>
    client.from(IMAGES_TABLE).update(changes).eq("id", id).eq("status", "pending").is("runpod_job_id", null);

  const runpod = runpodClient("image");
  let runpodJobId: string;
  try {
    runpodJobId = await runpod.submit(settings);
  } catch (error) {
    const refusal = errorMessage(error);
    console.error(`Runpod refused Image ${id}: ${refusal}`);
    const failed = await stillUnsent(serviceClient(), {
      status: "failed",
      error: refusal,
      finished_at: new Date().toISOString(),
    });
    if (failed.error) console.error(`Couldn't mark Image ${id} failed: ${failed.error.message}`);
    return session.respond(
      NextResponse.json({ error: "Runpod didn't accept the Job. Try again later.", id }, { status: 502 }),
    );
  }

  const { data, error } = await stillUnsent(session.supabase, { runpod_job_id: runpodJobId })
    .select()
    .maybeSingle<ImageRow>();
  if (error || !data) {
    console.error(`Couldn't record Runpod Job ${runpodJobId} on Image ${id}: ${error?.message ?? "row not pending"}`);
    await runpod.cancel(runpodJobId).catch(() => undefined);
    return couldNotSave();
  }
  return session.respond(NextResponse.json(toImageView(data), { status: 201 }));
}
