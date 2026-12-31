# Thriftloop migration scripts (Phase 2)

These scripts migrate data from the existing Render PostgreSQL database to Supabase.
They are **non-destructive** (no source deletes/overwrites) and designed to be rerunnable.

## Prerequisites
- Node.js 18+ (Node 22 is fine)
- Access to source Render Postgres (`SOURCE_DATABASE_URL`)
- Supabase project created, with migrations applied
- Supabase service role key (server-only)

## 1) Apply schema migrations
Apply SQL files in order (Supabase SQL editor or `supabase db push`):
1. `supabase/migrations/20261231000100_init_thriftloop_schema.sql`
2. `supabase/migrations/20261231000110_rls_policies.sql`
3. `supabase/migrations/20261231000120_storage_and_seed.sql`

## 2) Install script deps
```bash
cd scripts
npm install
```

## 3) Dry run (no writes)
```bash
SOURCE_DATABASE_URL="..." \
TARGET_DATABASE_URL="..." \
SUPABASE_URL="https://<ref>.supabase.co" \
SUPABASE_SERVICE_ROLE_KEY="..." \
DRY_RUN=1 \
node migrate-render-to-supabase.mjs
```

## 4) Run migration
```bash
SOURCE_DATABASE_URL="..." \
TARGET_DATABASE_URL="..." \
SUPABASE_URL="https://<ref>.supabase.co" \
SUPABASE_SERVICE_ROLE_KEY="..." \
node migrate-render-to-supabase.mjs
```

## 5) Verify
- Run `supabase/verification.sql` in Supabase SQL editor.
- Confirm row counts match source, orphan checks are 0, and order totals match.

## Password migration (Option A, approved)
- Existing users are created in Supabase Auth with a random temporary password (not exposed).
- Legacy PBKDF2 hashes are stored in `public.legacy_auth` (service-role only, RLS locked down).
- Phase 3/4 will add an Edge Function login bridge: on first login it verifies the legacy hash server-side, then sets the Supabase Auth password so future logins use normal Supabase Auth.
- No plaintext passwords are stored or logged.

## Notes
- The script preserves IDs/codes/order codes where possible and resets sequences.
- Upload blobs from the source `uploads` table are uploaded to Supabase Storage and product/seller image paths are rewritten to public Supabase URLs.
- Re-running is safe (upserts). Review the verification report before any production cutover.
