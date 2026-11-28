import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config";

let cached: SupabaseClient | undefined;

export function serviceClient() {
  const { supabaseUrl, supabaseServiceRoleKey } = config();
  return (cached ??= createClient(supabaseUrl, supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  }));
}
