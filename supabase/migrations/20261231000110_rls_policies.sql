-- Thriftloop / Jurab migration: RLS policies
-- Defense-in-depth. Most writes/privileged reads are performed by Edge Functions
-- using the service_role key (which bypasses RLS). These policies protect any
-- direct client access.

begin;

-- Helper: is current user an admin?
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin'
  );
$$;

-- Helper: current user's role
create or replace function public.current_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select p.role::text from public.profiles p where p.id = auth.uid();
$$;

-- Enable RLS
alter table public.profiles enable row level security;
alter table public.legacy_auth enable row level security;
alter table public.seller_invites enable row level security;
alter table public.seller_profiles enable row level security;
alter table public.products enable row level security;
alter table public.orders enable row level security;
alter table public.reviews enable row level security;
alter table public.photo_views enable row level security;
alter table public.site_settings enable row level security;
alter table public.payment_events enable row level security;

-- PROFILES
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_admin());

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update to authenticated
  using (id = auth.uid() or public.is_admin())
  with check (
    (public.is_admin())
    or (id = auth.uid() and role = (select p.role from public.profiles p where p.id = auth.uid()))
  );

-- No direct insert/delete by clients; handled by auth trigger / Edge Functions / service role.

-- LEGACY_AUTH: no policies on purpose (service role only).

-- SELLER_INVITES: admin only
drop policy if exists "invites_admin_select" on public.seller_invites;
create policy "invites_admin_select" on public.seller_invites
  for select to authenticated using (public.is_admin());

drop policy if exists "invites_admin_insert" on public.seller_invites;
create policy "invites_admin_insert" on public.seller_invites
  for insert to authenticated with check (public.is_admin());

drop policy if exists "invites_admin_update" on public.seller_invites;
create policy "invites_admin_update" on public.seller_invites
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- SELLER_PROFILES: owner or admin can read full row; no public direct read (contains address/phone).
drop policy if exists "seller_profiles_select_own_or_admin" on public.seller_profiles;
create policy "seller_profiles_select_own_or_admin" on public.seller_profiles
  for select to authenticated
  using (user_id = auth.uid() or public.is_admin());

drop policy if exists "seller_profiles_update_own" on public.seller_profiles;
create policy "seller_profiles_update_own" on public.seller_profiles
  for update to authenticated
  using (user_id = auth.uid() or public.is_admin())
  with check (user_id = auth.uid() or public.is_admin());

-- PRODUCTS: public can read active products; seller owns; admin can manage.
drop policy if exists "products_public_read_active" on public.products;
create policy "products_public_read_active" on public.products
  for select to anon, authenticated
  using (status = 'active' or seller_user_id = auth.uid() or public.is_admin());

drop policy if exists "products_seller_insert" on public.products;
create policy "products_seller_insert" on public.products
  for insert to authenticated
  with check (seller_user_id = auth.uid() and public.current_role() = 'seller');

drop policy if exists "products_seller_update" on public.products;
create policy "products_seller_update" on public.products
  for update to authenticated
  using (seller_user_id = auth.uid() or public.is_admin())
  with check (seller_user_id = auth.uid() or public.is_admin());

-- ORDERS: buyer/seller/admin read own; no direct client insert/update (Edge Functions handle checkout/payment/status).
drop policy if exists "orders_select_scoped" on public.orders;
create policy "orders_select_scoped" on public.orders
  for select to authenticated
  using (
    buyer_user_id = auth.uid()
    or seller_user_id = auth.uid()
    or public.is_admin()
  );

-- REVIEWS: public read; inserts via Edge Function (to enforce delivered-order rule consistently).
drop policy if exists "reviews_public_read" on public.reviews;
create policy "reviews_public_read" on public.reviews
  for select to anon, authenticated
  using (true);

-- PHOTO_VIEWS: user can read/insert own
drop policy if exists "photo_views_select_own" on public.photo_views;
create policy "photo_views_select_own" on public.photo_views
  for select to authenticated
  using (viewer_user_id = auth.uid() or public.is_admin());

drop policy if exists "photo_views_insert_own" on public.photo_views;
create policy "photo_views_insert_own" on public.photo_views
  for insert to authenticated
  with check (viewer_user_id = auth.uid());

-- SITE_SETTINGS: public read, admin write
drop policy if exists "site_settings_public_read" on public.site_settings;
create policy "site_settings_public_read" on public.site_settings
  for select to anon, authenticated
  using (true);

drop policy if exists "site_settings_admin_insert" on public.site_settings;
create policy "site_settings_admin_insert" on public.site_settings
  for insert to authenticated
  with check (public.is_admin());

drop policy if exists "site_settings_admin_update" on public.site_settings;
create policy "site_settings_admin_update" on public.site_settings
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- PAYMENT_EVENTS: no client policies (service role only).

-- Public-safe seller view for storefront/product joins (exposes only non-sensitive fields)
create or replace view public.public_seller_profiles as
select
  user_id,
  seller_code,
  photo_path,
  verification_status
from public.seller_profiles;

grant select on public.public_seller_profiles to anon, authenticated;

-- Public-safe product listing view (matches existing API shape needs)
create or replace view public.public_products as
select
  p.id,
  p.seller_user_id,
  p.name,
  p.category,
  p.price,
  p.condition,
  p.description,
  p.image_path,
  p.status,
  p.created_at,
  sp.seller_code,
  sp.photo_path as seller_photo,
  sp.verification_status as seller_verification_status
from public.products p
left join public.seller_profiles sp on sp.user_id = p.seller_user_id
where p.status = 'active';

grant select on public.public_products to anon, authenticated;

commit;
