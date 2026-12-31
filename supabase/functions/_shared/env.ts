export function requireEnv(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Missing env var: ${name}`);
  return v;
}

export function optionalEnv(name: string): string | undefined {
  const v = Deno.env.get(name);
  return v || undefined;
}

export const SUPABASE_URL = () =>
  optionalEnv("APP_SUPABASE_URL") || optionalEnv("SUPABASE_URL") || requireEnv("SUPABASE_URL");

export const SUPABASE_ANON_KEY = () => requireEnv("SUPABASE_ANON_KEY");

// Prefer legacy JWT service role key if provided (bypasses RLS reliably with supabase-js).
export const SUPABASE_SERVICE_ROLE_KEY = () =>
  optionalEnv("APP_SERVICE_ROLE_KEY") ||
  optionalEnv("SUPABASE_SERVICE_ROLE_KEY") ||
  optionalEnv("SERVICE_ROLE_KEY") ||
  requireEnv("SUPABASE_SERVICE_ROLE_KEY");
