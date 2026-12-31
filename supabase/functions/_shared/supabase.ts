import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL } from "./env.ts";

export function adminClient() {
  const url = SUPABASE_URL();
  const serviceKey = SUPABASE_SERVICE_ROLE_KEY();
  return createClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { apikey: serviceKey } },
  });
}

export function userClient(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  return createClient(SUPABASE_URL(), SUPABASE_ANON_KEY(), {
    global: { headers: { Authorization: auth } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export function getBearerToken(req: Request): string | null {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  return auth.slice(7).trim() || null;
}

export async function getAuthUser(req: Request) {
  const token = getBearerToken(req);
  if (!token) return { user: null, token: null, error: "Missing token" };
  const admin = adminClient();
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return { user: null, token, error: error?.message || "Invalid token" };
  return { user: data.user, token, error: null };
}
