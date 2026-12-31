-- Thriftloop / Jurab migration: storage buckets + default settings seed
-- Non-destructive: inserts only when missing.

begin;

-- Storage buckets (Supabase storage schema)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'product-images',
  'product-images',
  true,
  5242880, -- 5 MB
  array['image/jpeg','image/png','image/webp','image/gif']
)
on conflict (id) do nothing;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'seller-photos',
  'seller-photos',
  true,
  5242880, -- 5 MB
  array['image/jpeg','image/png','image/webp','image/gif']
)
on conflict (id) do nothing;

-- Storage policies (idempotent: drop/create)
-- Public read for product images (storefront)
drop policy if exists "product_images_public_read" on storage.objects;
create policy "product_images_public_read" on storage.objects
  for select to anon, authenticated
  using (bucket_id = 'product-images');

-- Authenticated sellers can upload product images to their own folder: <user_id>/...
drop policy if exists "product_images_seller_insert" on storage.objects;
create policy "product_images_seller_insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = auth.uid()::text
    and exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'seller')
  );

drop policy if exists "product_images_seller_update" on storage.objects;
create policy "product_images_seller_update" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "product_images_seller_delete" on storage.objects;
create policy "product_images_seller_delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- Seller photos: public read (matches current public seller photo behavior)
drop policy if exists "seller_photos_public_read" on storage.objects;
create policy "seller_photos_public_read" on storage.objects
  for select to anon, authenticated
  using (bucket_id = 'seller-photos');

-- Seller photo uploads are performed by Edge Function (service role) during invite-gated signup.
-- No direct client insert policy.

-- Default site settings (matches backend DEFAULT_SITE_SETTINGS)
insert into public.site_settings (key, value)
values (
  'catalog',
  jsonb_build_object(
    'categories', jsonb_build_object(
      'socks', jsonb_build_object('label','Socks','enabled',true,'locked',false,'order',1),
      'curated-pairs', jsonb_build_object('label','Curated Pairs','enabled',true,'locked',false,'order',2),
      'essentials', jsonb_build_object('label','Essentials','enabled',false,'locked',true,'order',3),
      'private-drops', jsonb_build_object('label','Private Drops','enabled',false,'locked',true,'order',4)
    ),
    'defaultCategory', 'socks'
  )
)
on conflict (key) do nothing;

commit;
