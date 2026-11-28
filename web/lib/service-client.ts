import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config";

let cached: SupabaseClient | undefined;

/** The service key's client: only for the Job follower and for publishing the limits at boot (ADR 0001). */
export function serviceClient() {
  const { supabaseUrl, supabaseServiceRoleKey } = config();
  return (cached ??= createClient(supabaseUrl, supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  }));
}
