import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { UNFINISHED_STATUSES } from "./image-view";
import { IMAGES_BUCKET, IMAGES_TABLE, type ImageRow } from "./images";

export type RetentionOptions = {
  userId?: string;
  now?: number;
};

export const IMAGE_RETENTION_MS = 7 * 24 * 60 * 60_000;

const EXPIRED_IMAGES_PER_RUN = 100;

const UNFINISHED_STATUS_LIST = `(${UNFINISHED_STATUSES.join(",")})`;

export async function deleteExpiredImages(service: SupabaseClient, { userId, now = Date.now() }: RetentionOptions) {
  const cutoff = new Date(now - IMAGE_RETENTION_MS).toISOString();
  let query = service
    .from(IMAGES_TABLE)
    .select("id, user_id, file_path")
    .not("status", "in", UNFINISHED_STATUS_LIST)
    .lt("created_at", cutoff)
    .order("created_at", { ascending: true })
    .limit(EXPIRED_IMAGES_PER_RUN);
  if (userId) query = query.eq("user_id", userId);
  const { data: rows, error } = await query.overrideTypes<Pick<ImageRow, "id" | "user_id" | "file_path">[], { merge: false }>();
  if (error) {
    console.error(`Job follower: couldn't list expired Images: ${error.message}`);
    return;
  }
  for (const row of rows ?? []) {
    if (row.file_path) {
      const removed = await service.storage.from(IMAGES_BUCKET).remove([row.file_path]);
      if (removed.error) {
        console.error(`Job follower: couldn't delete the file of expired Image ${row.id}: ${removed.error.message}`);
        continue;
      }
    }
    const deleted = await service
      .from(IMAGES_TABLE)
      .delete()
      .eq("id", row.id)
      .not("status", "in", UNFINISHED_STATUS_LIST)
      .lt("created_at", cutoff);
    if (deleted.error) console.error(`Job follower: couldn't delete expired Image ${row.id}: ${deleted.error.message}`);
  }
}

export async function pruneCountedJobs(service: SupabaseClient, { userId }: RetentionOptions) {
  const { error } = await service.rpc("prune_counted_jobs", { only_user: userId ?? null });
  if (error) console.error(`Job follower: couldn't prune old records of counted Jobs: ${error.message}`);
}
