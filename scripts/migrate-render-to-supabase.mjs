#!/usr/bin/env node
/**
 * Thriftloop / Jurab: Render Postgres -> Supabase migration (Phase 2)
 *
 * NON-DESTRUCTIVE. Idempotent where possible (upserts). Does NOT delete source data.
 *
 * What it migrates:
 *  - users -> Supabase Auth users + public.profiles + public.legacy_auth (password bridge)
 *  - seller_profiles, seller_invites, products, orders, reviews, site_settings, photo_views
 *  - uploads (images) -> Supabase Storage buckets (product-images / seller-photos)
 *
 * Requirements:
 *   cd scripts && npm install
 *
 * Env vars (required):
 *   SOURCE_DATABASE_URL          Render/source Postgres connection string
 *   TARGET_DATABASE_URL          Supabase Postgres connection string (use direct DB connection)
 *   SUPABASE_URL                 https://<project-ref>.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY    Supabase service role key (SERVER ONLY)
 *
 * Optional:
 *   DRY_RUN=1                    Read/report only, no writes
 *   MIGRATE_UPLOADS=1            Migrate upload blobs to Supabase Storage (default: 1)
 *   STORAGE_PRODUCT_BUCKET       default: product-images
 *   STORAGE_SELLER_BUCKET        default: seller-photos
 *
 * Usage:
 *   DRY_RUN=1 node scripts/migrate-render-to-supabase.mjs
 *   node scripts/migrate-render-to-supabase.mjs
 */
import crypto from 'node:crypto';
import pg from 'pg';

const { Client } = pg;

const cfg = {
  sourceUrl: process.env.SOURCE_DATABASE_URL,
  targetUrl: process.env.TARGET_DATABASE_URL,
  supabaseUrl: (process.env.SUPABASE_URL || '').replace(/\/$/, ''),
  serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  dryRun: process.env.DRY_RUN === '1',
  migrateUploads: process.env.MIGRATE_UPLOADS !== '0',
  productBucket: process.env.STORAGE_PRODUCT_BUCKET || 'product-images',
  sellerBucket: process.env.STORAGE_SELLER_BUCKET || 'seller-photos',
};

function req(name, value) {
  if (!value) throw new Error(`Missing required env var: ${name}`);
}
req('SOURCE_DATABASE_URL', cfg.sourceUrl);
req('TARGET_DATABASE_URL', cfg.targetUrl);
req('SUPABASE_URL', cfg.supabaseUrl);
req('SUPABASE_SERVICE_ROLE_KEY', cfg.serviceRoleKey);

const source = new Client({ connectionString: cfg.sourceUrl, ssl: sslFor(cfg.sourceUrl) });
const target = new Client({ connectionString: cfg.targetUrl, ssl: sslFor(cfg.targetUrl) });

function sslFor(url) {
  try {
    const u = new URL(url);
    const host = (u.hostname || '').toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1') return false;
    return { rejectUnauthorized: false };
  } catch {
    return { rejectUnauthorized: false };
  }
}

function log(...args) { console.log('[migrate]', ...args); }
function warn(...args) { console.warn('[migrate:warn]', ...args); }

async function count(client, table) {
  const r = await client.query(`select count(*)::int as n from ${table}`);
  return r.rows[0].n;
}

async function tableExists(client, table) {
  const r = await client.query(
    `select 1 from information_schema.tables where table_schema='public' and table_name=$1`,
    [table]
  );
  return r.rowCount > 0;
}

async function supabaseAdmin(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${cfg.supabaseUrl}/auth/v1/admin/${path.replace(/^\//, '')}`, {
    method,
    headers: {
      'apikey': cfg.serviceRoleKey,
      'Authorization': `Bearer ${cfg.serviceRoleKey}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`Supabase admin ${method} ${path} failed: ${res.status} ${text}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function supabaseStorageUpload(bucket, objectPath, bytes, contentType) {
  const url = `${cfg.supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${objectPath.split('/').map(encodeURIComponent).join('/')}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'apikey': cfg.serviceRoleKey,
      'Authorization': `Bearer ${cfg.serviceRoleKey}`,
      'Content-Type': contentType || 'application/octet-stream',
      'x-upsert': 'true',
    },
    body: bytes,
  });
  if (!res.ok) {
    const text = await res.text();
    // idempotent-ish: duplicate is okay
    if (res.status === 409 || /already exists/i.test(text)) return { ok: true, duplicate: true };
    throw new Error(`Storage upload failed ${bucket}/${objectPath}: ${res.status} ${text}`);
  }
  return { ok: true };
}

function randomPassword() {
  return crypto.randomBytes(24).toString('base64url') + 'Aa1!';
}

async function ensureAuthUser(user) {
  // Strategy A (approved): create Supabase Auth user with random password (unknown),
  // store legacy PBKDF2 hash in legacy_auth. A login bridge Edge Function will
  // verify legacy hash on first login and set the real Supabase password.
  const email = String(user.email).trim().toLowerCase();
  try {
    const created = await supabaseAdmin('users', {
      method: 'POST',
      body: {
        email,
        password: randomPassword(),
        email_confirm: true,
        user_metadata: {
          name: user.name || null,
          phone: user.phone || null,
          legacy_source: 'render',
          legacy_user_id: user.id,
        },
        app_metadata: {
          role: user.role,
          legacy_user_id: user.id,
        },
      },
    });
    return { id: created.id, created: true };
  } catch (err) {
    // If user already exists, look it up.
    const msg = String(err.message || '');
    if (err.status === 422 || err.status === 400 || /already|exists/i.test(msg)) {
      const list = await supabaseAdmin(`users?per_page=200&page=1`);
      const users = Array.isArray(list?.users) ? list.users : (Array.isArray(list) ? list : []);
      const found = users.find(u => String(u.email || '').toLowerCase() === email);
      if (found) return { id: found.id, created: false };
      // fallback: paginate a bit
      for (let page = 2; page <= 20; page++) {
        const pageList = await supabaseAdmin(`users?per_page=200&page=${page}`);
        const pageUsers = Array.isArray(pageList?.users) ? pageList.users : [];
        const f = pageUsers.find(u => String(u.email || '').toLowerCase() === email);
        if (f) return { id: f.id, created: false };
        if (pageUsers.length === 0) break;
      }
    }
    throw err;
  }
}

async function upsertProfile(client, profile) {
  await client.query(
    `insert into public.profiles (id,email,role,name,phone,created_at)
     values ($1,$2,$3,$4,$5,$6::timestamptz)
     on conflict (id) do update set
       email=excluded.email,
       role=excluded.role,
       name=excluded.name,
       phone=excluded.phone`,
    [profile.id, profile.email, profile.role, profile.name, profile.phone, profile.created_at]
  );
}

async function upsertLegacyAuth(client, row) {
  await client.query(
    `insert into public.legacy_auth (user_id,email,legacy_password_hash,password_algorithm)
     values ($1,$2,$3,'pbkdf2_sha256_200000')
     on conflict (user_id) do update set
       email=excluded.email,
       legacy_password_hash=excluded.legacy_password_hash,
       password_algorithm=excluded.password_algorithm`,
    [row.user_id, row.email, row.legacy_password_hash]
  );
}

async function migrateUsers() {
  const { rows: users } = await source.query(
    `select id,email,password_hash,role,name,phone,created_at from users order by id`
  );
  log(`source users: ${users.length}`);
  const idMap = new Map(); // old int id -> uuid
  const emailMap = new Map();

  for (const u of users) {
    const email = String(u.email).trim().toLowerCase();
    if (cfg.dryRun) {
      const fake = crypto.randomUUID();
      idMap.set(u.id, fake);
      emailMap.set(email, fake);
      continue;
    }
    const { id: uuid, created } = await ensureAuthUser(u);
    idMap.set(u.id, uuid);
    emailMap.set(email, uuid);
    await upsertProfile(target, {
      id: uuid, email, role: u.role, name: u.name, phone: u.phone, created_at: u.created_at,
    });
    await upsertLegacyAuth(target, {
      user_id: uuid, email, legacy_password_hash: u.password_hash,
    });
    log(` user ${u.id} ${email} -> ${uuid} ${created ? '(created)' : '(existing)'}`);
  }
  return { idMap, emailMap, count: users.length };
}

async function migrateSellerProfiles(idMap) {
  if (!(await tableExists(source, 'seller_profiles'))) { warn('source seller_profiles missing'); return 0; }
  const { rows } = await source.query(`select * from seller_profiles order by user_id`);
  log(`source seller_profiles: ${rows.length}`);
  for (const r of rows) {
    const uuid = idMap.get(r.user_id);
    if (!uuid) { warn(`seller_profile user_id=${r.user_id} has no mapped user`); continue; }
    if (cfg.dryRun) continue;
    await target.query(
      `insert into public.seller_profiles
       (user_id,seller_code,full_name,phone,city,nationality,handover_address,photo_path,verification_status,created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz)
       on conflict (user_id) do update set
         seller_code=excluded.seller_code,
         full_name=excluded.full_name,
         phone=excluded.phone,
         city=excluded.city,
         nationality=excluded.nationality,
         handover_address=excluded.handover_address,
         photo_path=excluded.photo_path,
         verification_status=excluded.verification_status`,
      [uuid, r.seller_code, r.full_name, r.phone, r.city, r.nationality, r.handover_address, r.photo_path, r.verification_status, r.created_at]
    );
  }
  return rows.length;
}

async function migrateSellerInvites(idMap) {
  if (!(await tableExists(source, 'seller_invites'))) return 0;
  const { rows } = await source.query(`select * from seller_invites order by id`);
  log(`source seller_invites: ${rows.length}`);
  for (const r of rows) {
    if (cfg.dryRun) continue;
    await target.query(
      `insert into public.seller_invites (id,token,status,created_by,created_at,used_at,used_by_user_id,expires_at)
       values ($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7,$8::timestamptz)
       on conflict (id) do update set
         token=excluded.token,
         status=excluded.status,
         used_at=excluded.used_at,
         used_by_user_id=excluded.used_by_user_id,
         expires_at=excluded.expires_at`,
      [r.id, r.token, r.status, r.created_by ? idMap.get(r.created_by) || null : null, r.created_at, r.used_at, r.used_by_user_id ? idMap.get(r.used_by_user_id) || null : null, r.expires_at]
    );
  }
  if (!cfg.dryRun && rows.length) {
    await target.query(`select setval(pg_get_serial_sequence('public.seller_invites','id'), (select max(id) from public.seller_invites))`);
  }
  return rows.length;
}

async function migrateProducts(idMap) {
  if (!(await tableExists(source, 'products'))) return 0;
  const { rows } = await source.query(`select * from products order by id`);
  log(`source products: ${rows.length}`);
  for (const r of rows) {
    const sellerUuid = idMap.get(r.seller_user_id);
    if (!sellerUuid) { warn(`product ${r.id} missing seller mapping`); continue; }
    if (cfg.dryRun) continue;
    await target.query(
      `insert into public.products
       (id,seller_user_id,name,category,price,condition,description,image_path,status,created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz)
       on conflict (id) do update set
         seller_user_id=excluded.seller_user_id,
         name=excluded.name,
         category=excluded.category,
         price=excluded.price,
         condition=excluded.condition,
         description=excluded.description,
         image_path=excluded.image_path,
         status=excluded.status`,
      [r.id, sellerUuid, r.name, r.category, r.price, r.condition, r.description, r.image_path, r.status, r.created_at]
    );
  }
  if (!cfg.dryRun && rows.length) {
    await target.query(`select setval(pg_get_serial_sequence('public.products','id'), (select max(id) from public.products))`);
  }
  return rows.length;
}

function parseJsonMaybe(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

async function migrateOrders(idMap) {
  if (!(await tableExists(source, 'orders'))) return 0;
  const { rows } = await source.query(`select * from orders order by id`);
  log(`source orders: ${rows.length}`);
  for (const r of rows) {
    const buyer = r.buyer_user_id ? idMap.get(r.buyer_user_id) || null : null;
    const seller = idMap.get(r.seller_user_id);
    if (!seller) { warn(`order ${r.id} missing seller mapping`); continue; }
    if (cfg.dryRun) continue;
    await target.query(
      `insert into public.orders
       (id,order_code,product_id,buyer_user_id,seller_user_id,buyer_name,buyer_phone,buyer_delivery_address,
        preferred_delivery_time,note,status,amount,checkout_ref,payment_status,payment_provider,payment_order_id,
        payment_id,paid_at,created_at,updated_at,custom_request_json,custom_request_status,custom_request_fee)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::timestamptz,$19::timestamptz,$20::timestamptz,$21::jsonb,$22,$23)
       on conflict (id) do update set
         order_code=excluded.order_code,
         status=excluded.status,
         amount=excluded.amount,
         checkout_ref=excluded.checkout_ref,
         payment_status=excluded.payment_status,
         payment_provider=excluded.payment_provider,
         payment_order_id=excluded.payment_order_id,
         payment_id=excluded.payment_id,
         paid_at=excluded.paid_at,
         updated_at=excluded.updated_at,
         custom_request_json=excluded.custom_request_json,
         custom_request_status=excluded.custom_request_status,
         custom_request_fee=excluded.custom_request_fee`,
      [r.id, r.order_code, r.product_id, buyer, seller, r.buyer_name, r.buyer_phone, r.buyer_delivery_address,
       r.preferred_delivery_time, r.note, r.status || 'requested', r.amount, r.checkout_ref, r.payment_status || 'unpaid',
       r.payment_provider, r.payment_order_id, r.payment_id, r.paid_at, r.created_at, r.updated_at,
       parseJsonMaybe(r.custom_request_json), r.custom_request_status, r.custom_request_fee]
    );
  }
  if (!cfg.dryRun && rows.length) {
    await target.query(`select setval(pg_get_serial_sequence('public.orders','id'), (select max(id) from public.orders))`);
  }
  return rows.length;
}

async function migrateReviews(idMap) {
  if (!(await tableExists(source, 'reviews'))) return 0;
  const { rows } = await source.query(`select * from reviews order by id`);
  log(`source reviews: ${rows.length}`);
  for (const r of rows) {
    if (cfg.dryRun) continue;
    await target.query(
      `insert into public.reviews (id,seller_user_id,buyer_user_id,order_id,rating,text,created_at)
       values ($1,$2,$3,$4,$5,$6,$7::timestamptz)
       on conflict (id) do update set
         rating=excluded.rating,
         text=excluded.text`,
      [r.id, idMap.get(r.seller_user_id) || null, r.buyer_user_id ? idMap.get(r.buyer_user_id) || null : null, r.order_id, r.rating, r.text, r.created_at]
    );
  }
  if (!cfg.dryRun && rows.length) {
    await target.query(`select setval(pg_get_serial_sequence('public.reviews','id'), (select max(id) from public.reviews))`);
  }
  return rows.length;
}

async function migrateSiteSettings() {
  if (!(await tableExists(source, 'site_settings'))) return 0;
  const { rows } = await source.query(`select key,value from site_settings`);
  log(`source site_settings: ${rows.length}`);
  for (const r of rows) {
    if (cfg.dryRun) continue;
    await target.query(
      `insert into public.site_settings (key,value)
       values ($1,$2::jsonb)
       on conflict (key) do update set value=excluded.value, updated_at=now()`,
      [r.key, typeof r.value === 'string' ? r.value : JSON.stringify(r.value)]
    );
  }
  return rows.length;
}

async function migratePhotoViews(idMap) {
  if (!(await tableExists(source, 'photo_views'))) return 0;
  const { rows } = await source.query(`select * from photo_views order by id`);
  log(`source photo_views: ${rows.length}`);
  for (const r of rows) {
    const viewer = idMap.get(r.viewer_user_id);
    if (!viewer) { warn(`photo_view ${r.id} missing viewer mapping`); continue; }
    if (cfg.dryRun) continue;
    await target.query(
      `insert into public.photo_views (id,photo_key,viewer_user_id,order_id,viewed_at)
       values ($1,$2,$3,$4,$5::timestamptz)
       on conflict (photo_key, viewer_user_id) do update set viewed_at=excluded.viewed_at`,
      [r.id, r.photo_key, viewer, r.order_id, r.viewed_at]
    );
  }
  if (!cfg.dryRun && rows.length) {
    await target.query(`select setval(pg_get_serial_sequence('public.photo_views','id'), (select max(id) from public.photo_views))`);
  }
  return rows.length;
}

function storagePublicUrl(bucket, objectPath) {
  const encoded = objectPath.split('/').map(encodeURIComponent).join('/');
  return `${cfg.supabaseUrl}/storage/v1/object/public/${encodeURIComponent(bucket)}/${encoded}`;
}

function guessBucketForPath(path) {
  const p = String(path || '').toLowerCase();
  if (p.includes('seller_')) return cfg.sellerBucket;
  return cfg.productBucket;
}

async function migrateUploadsAndRewritePaths() {
  if (!cfg.migrateUploads) { log('upload migration disabled (MIGRATE_UPLOADS=0)'); return { migrated: 0, rewrites: 0 }; }
  if (!(await tableExists(source, 'uploads'))) { warn('source uploads table missing; skipping upload blob migration'); return { migrated: 0, rewrites: 0 }; }
  const { rows } = await source.query(`select path, content_type, data, created_at from uploads order by created_at`);
  log(`source uploads: ${rows.length}`);

  const urlMap = new Map(); // old /uploads/foo -> public URL
  for (const r of rows) {
    const oldPath = r.path; // e.g. /uploads/...
    const name = String(oldPath).split('/').pop();
    const bucket = guessBucketForPath(name);
    const objectPath = `migrated/${name}`;
    const publicUrl = storagePublicUrl(bucket, objectPath);
    urlMap.set(oldPath, publicUrl);
    if (cfg.dryRun) continue;
    const bytes = Buffer.isBuffer(r.data) ? r.data : Buffer.from(r.data);
    await supabaseStorageUpload(bucket, objectPath, bytes, r.content_type || 'application/octet-stream');
    log(` uploaded ${oldPath} -> ${bucket}/${objectPath}`);
  }

  if (cfg.dryRun) return { migrated: rows.length, rewrites: 0 };

  // Rewrite product/seller image paths when they point to migrated uploads.
  let rewrites = 0;
  for (const [oldPath, newUrl] of urlMap.entries()) {
    const p = await target.query(`update public.products set image_path=$1 where image_path=$2`, [newUrl, oldPath]);
    const s = await target.query(`update public.seller_profiles set photo_path=$1 where photo_path=$2`, [newUrl, oldPath]);
    rewrites += (p.rowCount || 0) + (s.rowCount || 0);
  }
  return { migrated: rows.length, rewrites };
}

async function verify(idMap) {
  log('--- Verification ---');
  const tables = ['users', 'seller_profiles', 'seller_invites', 'products', 'orders', 'reviews', 'site_settings', 'photo_views'];
  const report = {};
  for (const t of tables) {
    const srcExists = await tableExists(source, t);
    const tgtExists = await tableExists(target, t === 'users' ? 'profiles' : t);
    const src = srcExists ? await count(source, t) : null;
    const tgt = tgtExists ? await count(target, t === 'users' ? 'profiles' : t) : null;
    report[t] = { source: src, target: tgt };
    log(`${t}: source=${src} target=${tgt}`);
  }

  // FK/orphan checks
  const checks = [
    ['orders_missing_product', `select count(*)::int as n from public.orders o left join public.products p on p.id=o.product_id where p.id is null`],
    ['orders_missing_seller', `select count(*)::int as n from public.orders o left join public.profiles p on p.id=o.seller_user_id where p.id is null`],
    ['products_missing_seller', `select count(*)::int as n from public.products pr left join public.profiles p on p.id=pr.seller_user_id where p.id is null`],
    ['reviews_missing_seller', `select count(*)::int as n from public.reviews r left join public.profiles p on p.id=r.seller_user_id where p.id is null`],
    ['seller_profiles_missing_user', `select count(*)::int as n from public.seller_profiles sp left join public.profiles p on p.id=sp.user_id where p.id is null`],
  ];
  for (const [name, sql] of checks) {
    const r = await target.query(sql);
    const n = r.rows[0].n;
    report[name] = n;
    log(`${name}: ${n}`);
  }

  // totals
  const totals = await target.query(`select coalesce(sum(amount),0) as total_amount, count(*)::int as n, count(*) filter (where payment_status='paid')::int as paid from public.orders`);
  report.order_totals = totals.rows[0];
  log(`order totals: ${JSON.stringify(totals.rows[0])}`);

  return report;
}

async function main() {
  log(`DRY_RUN=${cfg.dryRun} MIGRATE_UPLOADS=${cfg.migrateUploads}`);
  await source.connect();
  await target.connect();
  try {
    // Basic safety check: target schema exists
    const hasProfiles = await tableExists(target, 'profiles');
    if (!hasProfiles) throw new Error('Target schema missing (public.profiles not found). Run Supabase migrations first.');

    await target.query('begin');
    const { idMap } = await migrateUsers();
    const sp = await migrateSellerProfiles(idMap);
    const inv = await migrateSellerInvites(idMap);
    const prod = await migrateProducts(idMap);
    const ord = await migrateOrders(idMap);
    const rev = await migrateReviews(idMap);
    const settings = await migrateSiteSettings();
    const pv = await migratePhotoViews(idMap);
    if (cfg.dryRun) {
      await target.query('rollback');
      log('DRY_RUN: rolled back target transaction (no data written).');
    } else {
      await target.query('commit');
      log('target transaction committed.');
    }

    // uploads are outside SQL transaction (storage API)
    const uploadResult = cfg.dryRun ? { migrated: 0, rewrites: 0 } : await migrateUploadsAndRewritePaths();

    const report = cfg.dryRun ? null : await verify(idMap);
    log('--- Summary ---');
    log(JSON.stringify({ seller_profiles: sp, invites: inv, products: prod, orders: ord, reviews: rev, site_settings: settings, photo_views: pv, uploads: uploadResult }, null, 2));
    if (report) log('Verification report: ' + JSON.stringify(report));
    log('DONE. No source data was modified or deleted.');
  } catch (err) {
    try { await target.query('rollback'); } catch {}
    console.error('[migrate] FAILED:', err.message);
    console.error(err.stack);
    process.exitCode = 1;
  } finally {
    await source.end().catch(() => {});
    await target.end().catch(() => {});
  }
}

main();
