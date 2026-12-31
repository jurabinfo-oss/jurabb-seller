import { adminClient, getAuthUser } from "./supabase.ts";
import { errorJson } from "./cors.ts";

export type AppUser = {
  id: string;
  email: string;
  role: "admin" | "seller" | "customer";
  name: string | null;
  phone: string | null;
  created_at: string;
  seller_profile?: Record<string, unknown> | null;
};

export async function getCurrentAppUser(req: Request): Promise<{ user: AppUser | null; response?: Response }> {
  const { user, error } = await getAuthUser(req);
  if (!user) return { user: null, response: errorJson("Unauthorized", 401) };

  const admin = adminClient();
  const { data: profile, error: pErr } = await admin
    .from("profiles")
    .select("id,email,role,name,phone,created_at")
    .eq("id", user.id)
    .maybeSingle();

  if (pErr || !profile) return { user: null, response: errorJson("Unauthorized", 401) };

  const appUser: AppUser = {
    id: profile.id,
    email: profile.email,
    role: profile.role,
    name: profile.name,
    phone: profile.phone,
    created_at: profile.created_at,
  };

  if (profile.role === "seller") {
    const { data: sp } = await admin
      .from("seller_profiles")
      .select("*")
      .eq("user_id", user.id)
      .maybeSingle();
    appUser.seller_profile = sp ?? null;
  }

  return { user: appUser };
}

export async function requireRole(req: Request, roles: string[]) {
  const { user, response } = await getCurrentAppUser(req);
  if (!user) return { user: null, response: response ?? errorJson("Unauthorized", 401) };
  if (!roles.includes(user.role)) return { user: null, response: errorJson("Forbidden", 403) };
  return { user, response: undefined };
}
