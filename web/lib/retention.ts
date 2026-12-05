import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { UNFINISHED_STATUSES } from "./image-view";
import { IMAGES_BUCKET, IMAGES_TABLE } from "./images";
import { VIDEOS_BUCKET, VIDEOS_TABLE } from "./videos";

export type RetentionOptions = {
  userId?: string;
  now?: number;
};

export const IMAGE_RETENTION_MS = 7 * 24 * 60 * 60_000;

const EXPIRED_ROWS_PER_RUN = 100;

const UNFINISHED_STATUS_LIST = `(${UNFINISHED_STATUSES.join(",")})`;

type Kept = { table: string; bucket: string; noun: "Image" | "Video" };

export async function deleteExpiredImages(service: SupabaseClient, options: RetentionOptions) {
  await deleteExpired(service, { table: IMAGES_TABLE, bucket: IMAGES_BUCKET, noun: "Image" }, options);
}

// Videos expire as Images do (ADR 0010).
export async function deleteExpiredVideos(service: SupabaseClient, options: RetentionOptions) {
  await deleteExpired(service, { table: VIDEOS_TABLE, bucket: VIDEOS_BUCKET, noun: "Video" }, options);
}

// Deletes finished rows older than 7 days, file first, then row (ADR 0003), and never an unfinished one.
async function deleteExpired(
  service: SupabaseClient,
  { table, bucket, noun }: Kept,
  { userId, now = Date.now() }: RetentionOptions,
) {
  const cutoff = new Date(now - IMAGE_RETENTION_MS).toISOString();
  let query = service
    .from(table)
    .select("id, file_path")
    .not("status", "in", UNFINISHED_STATUS_LIST)
    .lt("created_at", cutoff)
    .order("created_at", { ascending: true })
    .limit(EXPIRED_ROWS_PER_RUN);
  if (userId) query = query.eq("user_id", userId);
  const { data: rows, error } = await query.overrideTypes<{ id: string; file_path: string | null }[], { merge: false }>();
  if (error) {
    console.error(`Job follower: couldn't list expired ${noun}s: ${error.message}`);
    return;
  }
  for (const row of rows ?? []) {
    if (row.file_path) {
      const removed = await service.storage.from(bucket).remove([row.file_path]);
      if (removed.error) {
        console.error(`Job follower: couldn't delete the file of expired ${noun} ${row.id}: ${removed.error.message}`);
        continue;
      }
    }
    const deleted = await service
      .from(table)
      .delete()
      .eq("id", row.id)
      .not("status", "in", UNFINISHED_STATUS_LIST)
      .lt("created_at", cutoff);
    if (deleted.error) console.error(`Job follower: couldn't delete expired ${noun} ${row.id}: ${deleted.error.message}`);
  }
}

export async function pruneCountedJobs(service: SupabaseClient, { userId }: RetentionOptions) {
  const { error } = await service.rpc("prune_counted_jobs", { only_user: userId ?? null });
  if (error) console.error(`Job follower: couldn't prune old records of counted Jobs: ${error.message}`);
}
