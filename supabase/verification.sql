-- Thriftloop migration verification (run in Supabase SQL editor after data migration)

-- 1) Row counts
select 'profiles' as table_name, count(*)::int as rows from public.profiles
union all select 'seller_profiles', count(*)::int from public.seller_profiles
union all select 'seller_invites', count(*)::int from public.seller_invites
union all select 'products', count(*)::int from public.products
union all select 'orders', count(*)::int from public.orders
union all select 'reviews', count(*)::int from public.reviews
union all select 'photo_views', count(*)::int from public.photo_views
union all select 'site_settings', count(*)::int from public.site_settings
union all select 'legacy_auth', count(*)::int from public.legacy_auth
order by table_name;

-- 2) Orphan / FK integrity checks (all should be 0)
select 'orders_missing_product' as check_name, count(*)::int as orphans
from public.orders o left join public.products p on p.id=o.product_id where p.id is null
union all
select 'orders_missing_seller', count(*)::int
from public.orders o left join public.profiles p on p.id=o.seller_user_id where p.id is null
union all
select 'orders_missing_buyer_profile', count(*)::int
from public.orders o left join public.profiles p on p.id=o.buyer_user_id
where o.buyer_user_id is not null and p.id is null
union all
select 'products_missing_seller', count(*)::int
from public.products pr left join public.profiles p on p.id=pr.seller_user_id where p.id is null
union all
select 'seller_profiles_missing_user', count(*)::int
from public.seller_profiles sp left join public.profiles p on p.id=sp.user_id where p.id is null
union all
select 'reviews_missing_seller', count(*)::int
from public.reviews r left join public.profiles p on p.id=r.seller_user_id where p.id is null
union all
select 'legacy_auth_missing_profile', count(*)::int
from public.legacy_auth la left join public.profiles p on p.id=la.user_id where p.id is null;

-- 3) Order/payment totals
select
  count(*)::int as total_orders,
  count(*) filter (where payment_status='paid')::int as paid_orders,
  count(*) filter (where payment_status='unpaid')::int as unpaid_orders,
  count(*) filter (where payment_status='pending')::int as pending_orders,
  coalesce(sum(amount),0) as total_amount,
  coalesce(sum(amount) filter (where payment_status='paid'),0) as paid_amount
from public.orders;

-- 4) Role distribution
select role, count(*)::int as users from public.profiles group by role order by role;

-- 5) RLS enabled check
select schemaname, tablename, rowsecurity
from pg_tables
where schemaname='public'
  and tablename in ('profiles','legacy_auth','seller_invites','seller_profiles','products','orders','reviews','photo_views','site_settings','payment_events')
order by tablename;
