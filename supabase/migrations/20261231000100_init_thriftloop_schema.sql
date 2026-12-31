-- Thriftloop / Jurab migration: initial Supabase schema
-- Phase 2: additive, non-destructive schema for Render(Postgres) -> Supabase migration.
-- Safe to run on a fresh Supabase project. Does NOT drop existing data.

begin;

create extension if not exists pgcrypto;

-- ---------- Enums/check helpers (idempotent via DO blocks) ----------
do $$ begin
  create type public.user_role as enum ('admin', 'seller', 'customer');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.seller_verification_status as enum ('pending', 'approved', 'rejected', 'suspended');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.product_status as enum ('active', 'sold', 'hidden');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.invite_status as enum ('active', 'used', 'revoked', 'expired');
exception when duplicate_object then null; end $$;

-- ---------- Profiles (maps to Supabase Auth users) ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text unique not null,
  role public.user_role not null default 'customer',
  name text,
  phone text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_profiles_role on public.profiles(role);
create index if not exists idx_profiles_phone on public.profiles(phone);
create index if not exists idx_profiles_email_lower on public.profiles(lower(email));

-- ---------- Legacy auth bridge (for PBKDF2 migration; service-role only) ----------
-- Stores the old Render password hash so the first login can be verified server-side
-- and upgraded to Supabase Auth. No plaintext passwords. Never exposed to clients.
create table if not exists public.legacy_auth (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  email text not null,
  legacy_password_hash text not null,
  password_algorithm text not null default 'pbkdf2_sha256_200000',
  migrated_at timestamptz,
  created_at timestamptz not null default now()
);

-- ---------- Seller invites ----------
create table if not exists public.seller_invites (
  id bigint generated always as identity primary key,
  token text unique not null,
  status public.invite_status not null default 'active',
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  used_at timestamptz,
  used_by_user_id uuid references public.profiles(id),
  expires_at timestamptz
);

create index if not exists idx_seller_invites_status on public.seller_invites(status);
create index if not exists idx_seller_invites_created_at on public.seller_invites(created_at desc);

-- ---------- Seller profiles ----------
create table if not exists public.seller_profiles (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  seller_code text unique not null,
  full_name text not null,
  phone text not null,
  city text not null,
  nationality text not null,
  handover_address text not null,
  photo_path text,
  verification_status public.seller_verification_status not null default 'pending',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_seller_profiles_verification on public.seller_profiles(verification_status);

-- ---------- Products ----------
create table if not exists public.products (
  id bigint generated always as identity primary key,
  seller_user_id uuid not null references public.profiles(id) on delete cascade,
  name text not null,
  category text not null,
  price numeric(12,2) not null check (price > 0),
  condition text,
  description text,
  image_path text,
  status public.product_status not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_products_seller on public.products(seller_user_id);
create index if not exists idx_products_status_created on public.products(status, created_at desc);
create index if not exists idx_products_category on public.products(category);

-- ---------- Orders ----------
create table if not exists public.orders (
  id bigint generated always as identity primary key,
  order_code text unique not null,
  product_id bigint not null references public.products(id),
  buyer_user_id uuid references public.profiles(id),
  seller_user_id uuid not null references public.profiles(id),
  buyer_name text,
  buyer_phone text not null,
  buyer_delivery_address text not null,
  preferred_delivery_time text,
  note text,
  status text not null default 'requested',
  amount numeric(12,2) not null check (amount >= 0),
  checkout_ref text,
  payment_status text not null default 'unpaid',
  payment_provider text,
  payment_order_id text,
  payment_id text,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  custom_request_json jsonb,
  custom_request_status text,
  custom_request_fee numeric(12,2)
);

create index if not exists idx_orders_buyer on public.orders(buyer_user_id, created_at desc);
create index if not exists idx_orders_seller on public.orders(seller_user_id, created_at desc);
create index if not exists idx_orders_checkout_ref on public.orders(checkout_ref);
create index if not exists idx_orders_payment_order_id on public.orders(payment_order_id);
create index if not exists idx_orders_status on public.orders(status);

-- ---------- Reviews ----------
create table if not exists public.reviews (
  id bigint generated always as identity primary key,
  seller_user_id uuid not null references public.profiles(id),
  buyer_user_id uuid references public.profiles(id),
  order_id bigint references public.orders(id),
  rating integer not null check (rating between 1 and 5),
  text text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_reviews_seller on public.reviews(seller_user_id, created_at desc);
create index if not exists idx_reviews_order on public.reviews(order_id);

-- ---------- Photo views (one-time view tracking) ----------
create table if not exists public.photo_views (
  id bigint generated always as identity primary key,
  photo_key text not null,
  viewer_user_id uuid not null references public.profiles(id) on delete cascade,
  order_id bigint references public.orders(id),
  viewed_at timestamptz not null default now(),
  unique (photo_key, viewer_user_id)
);

create index if not exists idx_photo_views_viewer on public.photo_views(viewer_user_id);

-- ---------- Site settings ----------
create table if not exists public.site_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- ---------- Payment events / idempotency ledger (for Razorpay safety) ----------
create table if not exists public.payment_events (
  id bigint generated always as identity primary key,
  provider text not null default 'razorpay',
  event_type text not null,
  provider_event_id text,
  provider_order_id text,
  provider_payment_id text,
  checkout_ref text,
  payload jsonb,
  processed_at timestamptz not null default now(),
  unique (provider, provider_event_id)
);

create index if not exists idx_payment_events_checkout_ref on public.payment_events(checkout_ref);
create index if not exists idx_payment_events_payment_id on public.payment_events(provider_payment_id);

-- ---------- updated_at trigger ----------
create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_profiles_updated_at on public.profiles;
create trigger set_profiles_updated_at before update on public.profiles
for each row execute function public.set_updated_at();

drop trigger if exists set_seller_profiles_updated_at on public.seller_profiles;
create trigger set_seller_profiles_updated_at before update on public.seller_profiles
for each row execute function public.set_updated_at();

drop trigger if exists set_products_updated_at on public.products;
create trigger set_products_updated_at before update on public.products
for each row execute function public.set_updated_at();

drop trigger if exists set_orders_updated_at on public.orders;
create trigger set_orders_updated_at before update on public.orders
for each row execute function public.set_updated_at();

commit;
