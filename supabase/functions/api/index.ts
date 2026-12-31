import { corsResponse, errorJson, json } from "../_shared/cors.ts";
import { adminClient, getAuthUser } from "../_shared/supabase.ts";
import { getCurrentAppUser, requireRole } from "../_shared/auth.ts";
import { verifyLegacyPbkdf2 } from "../_shared/legacy_password.ts";

type Json = Record<string, unknown>;

function nowIso() { return new Date().toISOString(); }

function normalizePhone(value: unknown) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function asString(v: unknown) { return typeof v === "string" ? v : v == null ? "" : String(v); }

async function readJson(req: Request): Promise<Json> {
  try {
    const text = await req.text();
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function parseMultipart(req: Request) {
  const form = await req.formData();
  const fields: Record<string, string> = {};
  const files: Record<string, File> = {};
  for (const [k, v] of form.entries()) {
    if (v instanceof File) files[k] = v;
    else fields[k] = String(v);
  }
  return { fields, files };
}

function getPath(url: URL) {
  // Supports both /functions/v1/api/<path> and /<path>
  let p = url.pathname;
  p = p.replace(/^\/functions\/v1\/api/, "");
  p = p.replace(/^\/api/, "");
  if (!p.startsWith("/")) p = "/" + p;
  return p;
}

function slugName(name: string) {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

async function uploadToStorage(bucket: string, path: string, file: File) {
  const admin = adminClient();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { error } = await admin.storage.from(bucket).upload(path, bytes, {
    contentType: file.type || "application/octet-stream",
    upsert: false,
  });
  if (error) throw new Error(error.message);
  const { data } = admin.storage.from(bucket).getPublicUrl(path);
  return data.publicUrl;
}

// ---------- Auth handlers (Phase 3, Option A bridge + email-only recovery) ----------

async function handleLogin(req: Request) {
  const body = await readJson(req);
  const email = asString(body.email).trim().toLowerCase();
  const password = asString(body.password);
  const role = asString(body.role).trim().toLowerCase();
  if (!email || !password) return errorJson("Invalid credentials", 401);

  const admin = adminClient();

  // Try normal Supabase Auth first
  let signIn = await admin.auth.signInWithPassword({ email, password });

  // Option A: legacy PBKDF2 bridge
  if (signIn.error || !signIn.data?.session) {
    const { data: profile } = await admin.from("profiles").select("id,email,role").eq("email", email).maybeSingle();
    if (profile) {
      const { data: legacy } = await admin.from("legacy_auth")
        .select("legacy_password_hash,migrated_at")
        .eq("user_id", profile.id)
        .maybeSingle();
      if (legacy?.legacy_password_hash && !legacy.migrated_at) {
        const ok = await verifyLegacyPbkdf2(password, legacy.legacy_password_hash);
        if (ok) {
          // Upgrade to Supabase Auth password (server-side only)
          const { error: updErr } = await admin.auth.admin.updateUserById(profile.id, { password });
          if (!updErr) {
            await admin.from("legacy_auth").update({ migrated_at: nowIso() }).eq("user_id", profile.id);
            signIn = await admin.auth.signInWithPassword({ email, password });
          }
        }
      }
    }
  }

  if (signIn.error || !signIn.data?.session || !signIn.data?.user) {
    return errorJson("Invalid credentials", 401);
  }

  const userId = signIn.data.user.id;
  const { data: profile } = await admin.from("profiles").select("id,email,role,name,phone,created_at").eq("id", userId).maybeSingle();
  if (!profile) return errorJson("Invalid credentials", 401);
  if (role && profile.role !== role && !(role === "admin" && profile.role === "admin")) {
    return errorJson("Invalid credentials for role", 401);
  }

  const user: Json = { ...profile };
  if (profile.role === "seller") {
    const { data: sp } = await admin.from("seller_profiles").select("*").eq("user_id", userId).maybeSingle();
    user.seller_profile = sp ?? null;
  }

  return json({ token: signIn.data.session.access_token, refresh_token: signIn.data.session.refresh_token, user });
}

async function handleRegisterCustomer(req: Request) {
  const body = await readJson(req);
  const email = asString(body.email).trim().toLowerCase();
  const password = asString(body.password);
  const name = asString(body.name).trim() || email.split("@")[0];
  const phone = asString(body.phone).trim();
  if (!email || !password) return errorJson("Email and password required", 400);
  if (password.length < 6) return errorJson("Password must be at least 6 characters", 400);
  if (phone && normalizePhone(phone).length < 10) return errorJson("Enter a valid mobile number", 400);

  const admin = adminClient();
  const { data: created, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { name, phone },
  });
  if (error || !created?.user) return errorJson("Could not create account", 400);

  const { error: pErr } = await admin.from("profiles").upsert({
    id: created.user.id,
    email,
    role: "customer",
    name,
    phone: phone || null,
    created_at: nowIso(),
  });
  if (pErr) return errorJson("Could not create account", 400);

  const signIn = await admin.auth.signInWithPassword({ email, password });
  if (signIn.error || !signIn.data?.session) return errorJson("Account created but login failed. Please login.", 500);

  return json({
    token: signIn.data.session.access_token,
    refresh_token: signIn.data.session.refresh_token,
    user: { id: created.user.id, email, role: "customer", name, phone: phone || null, created_at: nowIso() },
  }, 201);
}

async function handleMe(req: Request) {
  const { user, response } = await getCurrentAppUser(req);
  if (!user) return response!;
  return json({ user });
}

async function handleLogout(_req: Request) {
  // Supabase stateless JWT: client signs out. Endpoint kept for compatibility.
  return json({ ok: true });
}

// Email-only recovery (approved): trigger Supabase reset email.
async function handleForgotPassword(req: Request) {
  const body = await readJson(req);
  const identifier = asString(body.identifier).trim().toLowerCase();
  if (!identifier) return errorJson("Email address required", 400);
  if (!identifier.includes("@")) {
    return errorJson("Password recovery is available by email only. Please enter your account email address.", 400);
  }
  const admin = adminClient();
  const redirectTo = Deno.env.get("SITE_RESET_URL") || undefined;
  // Do not reveal whether account exists; Supabase also handles this, but we keep response stable.
  await admin.auth.resetPasswordForEmail(identifier, redirectTo ? { redirectTo } : undefined);
  return json({ ok: true, channel: "email", destination: identifier.replace(/(^..).+(@.*$)/, "$1***$2") });
}

// For email-only recovery, frontend should use Supabase recovery session flow.
// This endpoint supports a compatibility path when a valid access token (recovery session) is provided.
async function handleResetPassword(req: Request) {
  const body = await readJson(req);
  const password = asString(body.password);
  if (!password || password.length < 6) return errorJson("Password must be at least 6 characters", 400);

  const { user, error } = await getAuthUser(req);
  if (!user) {
    return errorJson("Open the password reset link from your email to set a new password.", 400);
  }
  const admin = adminClient();
  const { error: updErr } = await admin.auth.admin.updateUserById(user.id, { password });
  if (updErr) return errorJson("Could not reset password", 400);
  await admin.from("legacy_auth").update({ migrated_at: nowIso() }).eq("user_id", user.id);
  return json({ ok: true });
}

// ---------- Site settings ----------
const DEFAULT_SITE_SETTINGS = {
  categories: {
    socks: { label: "Socks", enabled: true, locked: false, order: 1 },
    "curated-pairs": { label: "Curated Pairs", enabled: true, locked: false, order: 2 },
    essentials: { label: "Essentials", enabled: false, locked: true, order: 3 },
    "private-drops": { label: "Private Drops", enabled: false, locked: true, order: 4 },
  },
  defaultCategory: "socks",
};

async function handleGetSiteSettings() {
  const admin = adminClient();
  const { data } = await admin.from("site_settings").select("value").eq("key", "catalog").maybeSingle();
  const settings = (data?.value as Json) ?? DEFAULT_SITE_SETTINGS;
  return json({ settings });
}

async function handleSaveSiteSettings(req: Request) {
  const { response } = await requireRole(req, ["admin"]);
  if (response) return response;
  const body = await readJson(req);
  const incoming = (body.settings && typeof body.settings === "object") ? body.settings as Json : body;
  const current = structuredClone(DEFAULT_SITE_SETTINGS) as any;
  // merge with existing
  const admin = adminClient();
  const { data } = await admin.from("site_settings").select("value").eq("key", "catalog").maybeSingle();
  const existing = (data?.value as any) ?? current;
  const merged = structuredClone(existing);
  if (incoming.categories && typeof incoming.categories === "object") {
    merged.categories = merged.categories || {};
    for (const [key, value] of Object.entries(incoming.categories as Record<string, any>)) {
      if (!merged.categories[key] || typeof value !== "object") continue;
      merged.categories[key].enabled = !!value.enabled;
      if ("locked" in value) merged.categories[key].locked = !!value.locked;
      if (typeof value.label === "string") merged.categories[key].label = value.label;
      if (value.order != null && !Number.isNaN(Number(value.order))) merged.categories[key].order = Number(value.order);
    }
  }
  if (typeof incoming.defaultCategory === "string" && merged.categories?.[incoming.defaultCategory]) {
    merged.defaultCategory = incoming.defaultCategory;
  }
  await admin.from("site_settings").upsert({ key: "catalog", value: merged, updated_at: nowIso() });
  return json({ settings: merged });
}

// ---------- Products ----------
function shapePublicProduct(row: any) {
  return {
    id: row.id,
    seller_user_id: row.seller_user_id,
    name: row.name,
    category: row.category,
    price: row.price,
    condition: row.condition,
    description: row.description,
    image_path: row.image_path,
    status: row.status,
    created_at: row.created_at,
    seller: {
      seller_code: row.seller_code ?? row.seller?.seller_code ?? null,
      photo_path: row.seller_photo ?? row.seller?.photo_path ?? null,
      verification_status: row.seller_verification_status ?? row.seller?.verification_status ?? null,
    },
  };
}

async function handleListProducts() {
  const admin = adminClient();
  const { data, error } = await admin
    .from("products")
    .select("id,seller_user_id,name,category,price,condition,description,image_path,status,created_at,seller_profiles(seller_code,photo_path,verification_status)")
    .eq("status", "active")
    .order("created_at", { ascending: false });
  if (error) return errorJson(error.message, 500);
  const products = (data || []).map((r: any) => ({
    id: r.id, seller_user_id: r.seller_user_id, name: r.name, category: r.category, price: r.price,
    condition: r.condition, description: r.description, image_path: r.image_path, status: r.status, created_at: r.created_at,
    seller: {
      seller_code: r.seller_profiles?.seller_code ?? null,
      photo_path: r.seller_profiles?.photo_path ?? null,
      verification_status: r.seller_profiles?.verification_status ?? null,
    },
  }));
  return json({ products });
}

async function handleGetProduct(id: number) {
  const admin = adminClient();
  const { data, error } = await admin
    .from("products")
    .select("id,seller_user_id,name,category,price,condition,description,image_path,status,created_at,seller_profiles(seller_code,photo_path,verification_status)")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return errorJson("Not found", 404);
  const r: any = data;
  return json({ product: {
    id: r.id, seller_user_id: r.seller_user_id, name: r.name, category: r.category, price: r.price,
    condition: r.condition, description: r.description, image_path: r.image_path, status: r.status, created_at: r.created_at,
    seller: { seller_code: r.seller_profiles?.seller_code ?? null, photo_path: r.seller_profiles?.photo_path ?? null },
  }});
}

// ---------- Invites ----------
async function handleListInvites(req: Request) {
  const { response } = await requireRole(req, ["admin"]);
  if (response) return response;
  const admin = adminClient();
  const { data, error } = await admin.from("seller_invites").select("*").order("created_at", { ascending: false });
  if (error) return errorJson(error.message, 500);
  return json({ invites: data || [] });
}

async function handleCreateInvite(req: Request) {
  const { user, response } = await requireRole(req, ["admin"]);
  if (response) return response;
  const admin = adminClient();
  const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const { data, error } = await admin.from("seller_invites").insert({
    token, status: "active", created_by: user!.id, created_at: nowIso(),
  }).select("*").single();
  if (error) return errorJson(error.message, 500);
  return json({ invite: data }, 201);
}

async function handleValidateInvite(url: URL) {
  const token = (url.searchParams.get("token") || "").trim();
  if (!token) return json({ valid: false, error: "Missing token" }, 400);
  const admin = adminClient();
  const { data } = await admin.from("seller_invites").select("token,status").eq("token", token).maybeSingle();
  if (!data || data.status !== "active") return json({ valid: false });
  return json({ valid: true, token });
}

// ---------- Seller signup (multipart) ----------
async function handleSellerSignup(req: Request) {
  const { fields, files } = await parseMultipart(req);
  const inviteToken = asString(fields.invite_token).trim();
  const fullName = asString(fields.full_name).trim();
  const email = asString(fields.email).trim().toLowerCase();
  const phone = asString(fields.phone).trim();
  const password = asString(fields.password);
  const city = asString(fields.city).trim();
  const nationality = asString(fields.nationality).trim() || "Indian";
  const handoverAddress = asString(fields.handover_address).trim();
  const photo = files.photo;

  if (!inviteToken) return errorJson("Invite token required", 400);
  if (!fullName || !email || !phone || !password || !city || !nationality || !handoverAddress) return errorJson("Missing required fields", 400);
  if (nationality.toLowerCase() !== "indian") return errorJson("Nationality must be Indian", 400);
  if (!photo || photo.size === 0) return errorJson("Real photo is required", 400);

  const admin = adminClient();
  const { data: invite } = await admin.from("seller_invites").select("*").eq("token", inviteToken).eq("status", "active").maybeSingle();
  if (!invite) return errorJson("Invalid or used invite", 400);

  const { data: existing } = await admin.from("profiles").select("id").eq("email", email).maybeSingle();
  if (existing) return errorJson("Email already registered", 400);

  const { data: created, error: cErr } = await admin.auth.admin.createUser({
    email, password, email_confirm: true, user_metadata: { name: fullName, phone, role: "seller" },
  });
  if (cErr || !created?.user) return errorJson("Signup failed", 500);
  const uid = created.user.id;

  try {
    const ext = (photo.name?.split(".").pop() || "jpg").toLowerCase();
    const photoPath = `${uid}/seller_${crypto.randomUUID()}.${slugName(ext)}`;
    const photoUrl = await uploadToStorage("seller-photos", photoPath, photo);

    const sellerCode = "SELL-" + crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
    const { error: pErr } = await admin.from("profiles").upsert({
      id: uid, email, role: "seller", name: fullName, phone, created_at: nowIso(),
    });
    if (pErr) throw pErr;

    const { error: spErr } = await admin.from("seller_profiles").insert({
      user_id: uid, seller_code: sellerCode, full_name: fullName, phone, city, nationality: "Indian",
      handover_address: handoverAddress, photo_path: photoUrl, verification_status: "pending", created_at: nowIso(),
    });
    if (spErr) throw spErr;

    await admin.from("seller_invites").update({ status: "used", used_at: nowIso(), used_by_user_id: uid }).eq("id", invite.id);

    const signIn = await admin.auth.signInWithPassword({ email, password });
    if (signIn.error || !signIn.data?.session) throw new Error("Login failed after signup");

    return json({
      token: signIn.data.session.access_token,
      refresh_token: signIn.data.session.refresh_token,
      user: {
        id: uid, email, role: "seller", name: fullName, phone, created_at: nowIso(),
        seller_profile: { user_id: uid, seller_code: sellerCode, full_name: fullName, phone, city, nationality: "Indian", handover_address: handoverAddress, photo_path: photoUrl, verification_status: "pending" },
      },
    }, 201);
  } catch (e) {
    // best-effort cleanup to avoid orphan auth user on partial failure
    await admin.from("seller_profiles").delete().eq("user_id", uid);
    await admin.from("profiles").delete().eq("id", uid);
    await admin.auth.admin.deleteUser(uid);
    return errorJson("Signup failed", 500);
  }
}

// ---------- Seller products ----------
async function handleSellerListProducts(req: Request) {
  const { user, response } = await requireRole(req, ["seller"]);
  if (response) return response;
  const admin = adminClient();
  const { data, error } = await admin.from("products").select("*").eq("seller_user_id", user!.id).order("created_at", { ascending: false });
  if (error) return errorJson(error.message, 500);
  return json({ products: data || [] });
}

async function handleSellerCreateProduct(req: Request) {
  const { user, response } = await requireRole(req, ["seller"]);
  if (response) return response;
  const { fields, files } = await parseMultipart(req);
  const name = asString(fields.name).trim();
  const category = asString(fields.category).trim().toLowerCase();
  const price = Number(fields.price);
  const condition = asString(fields.condition).trim() || null;
  const description = asString(fields.description).trim() || null;
  const allowed = new Set(["socks", "curated-pairs", "essentials", "private-drops", "panties", "bra", "underwear"]);
  if (!name || !allowed.has(category) || !Number.isFinite(price) || price <= 0) {
    return errorJson("Name, valid category and price required", 400);
  }
  let imagePath: string | null = null;
  const image = files.image;
  if (image && image.size > 0) {
    const ext = (image.name?.split(".").pop() || "jpg").toLowerCase();
    const path = `${user!.id}/product_${crypto.randomUUID()}.${slugName(ext)}`;
    imagePath = await uploadToStorage("product-images", path, image);
  }
  const admin = adminClient();
  const { data, error } = await admin.from("products").insert({
    seller_user_id: user!.id, name, category, price, condition, description, image_path: imagePath, status: "active", created_at: nowIso(),
  }).select("*").single();
  if (error) return errorJson(error.message, 500);
  return json({ product: data }, 201);
}

async function handleSellerUpdateProductStatus(req: Request, productId: number) {
  const { user, response } = await requireRole(req, ["seller"]);
  if (response) return response;
  const body = await readJson(req);
  const status = asString(body.status).trim().toLowerCase();
  if (!["active", "sold", "hidden"].includes(status)) return errorJson("Invalid status", 400);
  const admin = adminClient();
  const { data, error } = await admin.from("products").update({ status }).eq("id", productId).eq("seller_user_id", user!.id).select("*").maybeSingle();
  if (error || !data) return errorJson("Product not found", 404);
  return json({ product: data });
}

// ---------- Orders / admin / seller ----------
async function handleListOrders(req: Request) {
  const { user, response } = await requireRole(req, ["admin", "seller", "customer"]);
  if (response) return response;
  const admin = adminClient();
  let q = admin.from("orders").select("*, products(name), seller_profiles(seller_code)").order("created_at", { ascending: false });
  if (user!.role === "seller") q = q.eq("seller_user_id", user!.id);
  if (user!.role === "customer") q = q.eq("buyer_user_id", user!.id);
  const { data, error } = await q;
  if (error) return errorJson(error.message, 500);
  const orders = (data || []).map((o: any) => ({
    ...o,
    product_name: o.products?.name ?? null,
    seller_code: o.seller_profiles?.seller_code ?? null,
    products: undefined,
    seller_profiles: undefined,
  }));
  return json({ orders });
}

async function handleUpdateOrderStatus(req: Request, orderId: number) {
  const { user, response } = await requireRole(req, ["admin", "seller"]);
  if (response) return response;
  const body = await readJson(req);
  const status = asString(body.status).trim();
  if (!status) return errorJson("status required", 400);
  const admin = adminClient();
  const { data: order } = await admin.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (!order) return errorJson("Not found", 404);
  if (user!.role === "seller" && order.seller_user_id !== user!.id) return errorJson("Forbidden", 403);
  const { data, error } = await admin.from("orders").update({ status, updated_at: nowIso() }).eq("id", orderId).select("*").single();
  if (error) return errorJson(error.message, 500);
  return json({ order: data });
}

async function handleAdminSummary(req: Request) {
  const { response } = await requireRole(req, ["admin"]);
  if (response) return response;
  const admin = adminClient();
  const [customers, sellers, products, orders, recentOrders, newSellers] = await Promise.all([
    admin.from("profiles").select("id", { count: "exact", head: true }).eq("role", "customer"),
    admin.from("seller_profiles").select("user_id", { count: "exact", head: true }),
    admin.from("products").select("id", { count: "exact", head: true }).eq("status", "active"),
    admin.from("orders").select("amount"),
    admin.from("orders").select("*, products(name), seller_profiles(seller_code)").order("created_at", { ascending: false }).limit(5),
    admin.from("seller_profiles").select("*").order("created_at", { ascending: false }).limit(5),
  ]);
  const orderValue = (orders.data || []).reduce((n: number, o: any) => n + Number(o.amount || 0), 0);
  const recent = (recentOrders.data || []).map((o: any) => ({ ...o, product_name: o.products?.name ?? null, seller_code: o.seller_profiles?.seller_code ?? null }));
  return json({
    summary: { customers: customers.count || 0, sellers: sellers.count || 0, active_products: products.count || 0, order_value: orderValue },
    recent_orders: recent,
    new_sellers: newSellers.data || [],
  });
}

async function handleAdminUsers(req: Request) {
  const { response } = await requireRole(req, ["admin"]);
  if (response) return response;
  const admin = adminClient();
  const { data, error } = await admin.from("profiles").select("id,email,role,name,created_at").order("created_at", { ascending: false });
  if (error) return errorJson(error.message, 500);
  const users = (data || []).map((u: any, idx: number) => ({ ...u, id: idx + 1, auth_id: u.id })); // keep numeric-ish id field harmless; frontend displays it
  // Better preserve a stable display id: use a short hash-like number is not needed; keep real id as string? frontend expects #id.
  // But easier to return row_number-like; actual admin UI just displays.
  const users2 = (data || []).map((u: any) => ({ id: u.id, email: u.email, role: u.role, name: u.name, created_at: u.created_at }));
  return json({ users: users2 });
}

async function handleAdminSellers(req: Request) {
  const { response } = await requireRole(req, ["admin"]);
  if (response) return response;
  const admin = adminClient();
  const { data: sellers, error } = await admin.from("seller_profiles").select("*").order("created_at", { ascending: false });
  if (error) return errorJson(error.message, 500);
  const enriched = await Promise.all((sellers || []).map(async (s: any) => {
    const [pc, oc] = await Promise.all([
      admin.from("products").select("id", { count: "exact", head: true }).eq("seller_user_id", s.user_id),
      admin.from("orders").select("id", { count: "exact", head: true }).eq("seller_user_id", s.user_id),
    ]);
    return { ...s, product_count: pc.count || 0, order_count: oc.count || 0 };
  }));
  return json({ sellers: enriched });
}

async function handleAdminProducts(req: Request) {
  const { response } = await requireRole(req, ["admin"]);
  if (response) return response;
  const admin = adminClient();
  const { data, error } = await admin.from("products").select("*, seller_profiles(seller_code,full_name)").order("created_at", { ascending: false });
  if (error) return errorJson(error.message, 500);
  const products = (data || []).map((p: any) => ({ ...p, seller_code: p.seller_profiles?.seller_code ?? null, seller_name: p.seller_profiles?.full_name ?? null, seller_profiles: undefined }));
  return json({ products });
}

// ---------- Reviews ----------
async function handleListSellerReviews(sellerId: string) {
  const admin = adminClient();
  const { data, error } = await admin.from("reviews").select("id,rating,text,created_at").eq("seller_user_id", sellerId).order("created_at", { ascending: false });
  if (error) return errorJson(error.message, 500);
  return json({ reviews: data || [] });
}

async function handleCreateSellerReview(req: Request, sellerId: string) {
  const { user, response } = await requireRole(req, ["customer"]);
  if (response) return response;
  const body = await readJson(req);
  const rating = Number(body.rating);
  const text = asString(body.text).trim();
  const orderId = body.order_id == null ? null : Number(body.order_id);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !text) return errorJson("rating 1-5 and text required", 400);

  const admin = adminClient();
  const { data: seller } = await admin.from("profiles").select("id,role").eq("id", sellerId).eq("role", "seller").maybeSingle();
  if (!seller) return errorJson("Seller not found", 404);

  if (orderId != null) {
    if (!Number.isInteger(orderId)) return errorJson("Invalid order_id", 400);
    const { data: order } = await admin.from("orders").select("id,seller_user_id,buyer_user_id,status").eq("id", orderId).maybeSingle();
    if (!order || order.buyer_user_id !== user!.id || order.seller_user_id !== sellerId) return errorJson("Order is not eligible for this review", 403);
    if (order.status !== "delivered") return errorJson("Reviews are allowed after delivery", 400);
    const { data: dup } = await admin.from("reviews").select("id").eq("seller_user_id", sellerId).eq("buyer_user_id", user!.id).eq("order_id", orderId).maybeSingle();
    if (dup) return errorJson("Review already exists for this order", 409);
  }

  const { data, error } = await admin.from("reviews").insert({
    seller_user_id: sellerId, buyer_user_id: user!.id, order_id: orderId, rating, text, created_at: nowIso(),
  }).select("id,seller_user_id,rating,text,created_at").single();
  if (error) return errorJson(error.message, 500);
  return json({ review: data }, 201);
}

// ---------- Photo views ----------
async function handlePhotoViewStatus(req: Request, url: URL) {
  const { user, response } = await requireRole(req, ["admin", "seller", "customer"]);
  if (response) return response;
  const key = (url.searchParams.get("key") || "").trim();
  if (!key) return errorJson("Missing key", 400);
  const admin = adminClient();
  const { data } = await admin.from("photo_views").select("viewed_at").eq("photo_key", key).eq("viewer_user_id", user!.id).maybeSingle();
  return json({ key, viewed: !!data, viewed_at: data?.viewed_at ?? null });
}

async function handlePhotoViewMark(req: Request) {
  const { user, response } = await requireRole(req, ["admin", "seller", "customer"]);
  if (response) return response;
  const body = await readJson(req);
  const key = asString(body.key).trim();
  const orderId = body.order_id == null ? null : Number(body.order_id);
  if (!key) return errorJson("Missing key", 400);
  const admin = adminClient();
  const { data: existing } = await admin.from("photo_views").select("id,viewed_at").eq("photo_key", key).eq("viewer_user_id", user!.id).maybeSingle();
  if (existing) return json({ ok: true, viewed: true, viewed_at: existing.viewed_at });
  const viewedAt = nowIso();
  const { error } = await admin.from("photo_views").insert({ photo_key: key, viewer_user_id: user!.id, order_id: orderId, viewed_at: viewedAt });
  if (error) {
    const { data: again } = await admin.from("photo_views").select("viewed_at").eq("photo_key", key).eq("viewer_user_id", user!.id).maybeSingle();
    return json({ ok: true, viewed: true, viewed_at: again?.viewed_at ?? viewedAt });
  }
  return json({ ok: true, viewed: true, viewed_at: viewedAt });
}

// ---------- Razorpay / checkout ----------
function razorpayConfig() {
  const keyId = Deno.env.get("RAZORPAY_KEY_ID")?.trim() || "";
  const keySecret = Deno.env.get("RAZORPAY_KEY_SECRET")?.trim() || "";
  return { keyId, keySecret, configured: !!(keyId && keySecret) };
}

async function razorpayCreateOrder(amountPaise: number, receipt: string) {
  const { keyId, keySecret } = razorpayConfig();
  const auth = btoa(`${keyId}:${keySecret}`);
  const res = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Basic ${auth}` },
    body: JSON.stringify({ amount: Math.round(amountPaise), currency: "INR", receipt, payment_capture: 1 }),
  });
  const text = await res.text();
  let data: any = null; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`Razorpay order failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
  return data;
}

async function verifyRazorpaySignature(orderId: string, paymentId: string, signature: string) {
  const { keySecret } = razorpayConfig();
  if (!keySecret) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(keySecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(`${orderId}|${paymentId}`));
  const expected = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, "0")).join("");
  // timing-safe compare
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

async function handlePaymentsConfig() {
  const { keyId, configured } = razorpayConfig();
  return json({ provider: "razorpay", configured, key_id: configured ? keyId : null });
}

async function handleCheckoutCreate(req: Request) {
  const { user, response } = await requireRole(req, ["customer"]);
  if (response) return response;
  const body = await readJson(req);
  let rawItems = Array.isArray(body.items) ? body.items : null;
  if (!rawItems && body.product_id) rawItems = [{ product_id: body.product_id, quantity: body.quantity || 1 }];
  if (!rawItems || rawItems.length === 0) return errorJson("At least one product is required", 400);

  const buyerDeliveryAddress = asString(body.buyer_delivery_address).trim();
  const buyerPhone = asString(body.buyer_phone).trim();
  const preferredDeliveryTime = body.preferred_delivery_time ?? null;
  const note = asString(body.note).trim();
  const customRequest = (body.custom_request && typeof body.custom_request === "object") ? body.custom_request as any : null;

  if (!buyerDeliveryAddress || !buyerPhone) return errorJson("Delivery address and phone number are required", 400);

  const requested: Array<{ pid: number; qty: number }> = [];
  for (const raw of rawItems as any[]) {
    const pid = Number(raw.product_id);
    const qty = Math.max(1, Number(raw.quantity || 1));
    if (!Number.isInteger(pid) || !Number.isInteger(qty)) return errorJson("Invalid product in cart", 400);
    if (qty > 10) return errorJson("Maximum quantity is 10 per product", 400);
    requested.push({ pid, qty });
  }

  let customRequestJson: any = null;
  let customRequestStatus: string | null = null;
  let customRequestFee = 0;
  if (customRequest?.enabled) {
    const allowedTags = new Set(["Extended Wear", "Custom Request", "Personal Note", "Vacuum Sealed"]);
    const tags = Array.isArray(customRequest.tags) ? customRequest.tags.filter((t: any) => allowedTags.has(String(t))).slice(0, 6) : [];
    const instructions = asString(customRequest.instructions).slice(0, 1000);
    customRequestFee = Math.max(0, Number(customRequest.addon_fee || 0) || 0);
    customRequestJson = { enabled: true, tags, instructions, addon_fee: customRequestFee };
    customRequestStatus = "Pending Approval";
  }

  const admin = adminClient();
  const products: Array<{ product: any; qty: number }> = [];
  let total = 0;
  for (const item of requested) {
    const { data: product } = await admin.from("products").select("*").eq("id", item.pid).eq("status", "active").maybeSingle();
    if (!product) return errorJson("One of the products is no longer available", 400);
    products.push({ product, qty: item.qty });
    total += Number(product.price) * item.qty;
  }
  total += customRequestFee;
  if (total <= 0) return errorJson("Invalid order total", 400);

  const checkoutRef = "CHK-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
  const rz = razorpayConfig();
  let razorpayOrder: any = null;
  if (rz.configured) {
    try {
      razorpayOrder = await razorpayCreateOrder(Math.round(total * 100), checkoutRef);
    } catch (e) {
      return errorJson(String((e as Error).message || e), 502);
    }
  }

  const paymentStatus = razorpayOrder ? "pending" : "unpaid";
  const paymentProvider = razorpayOrder ? "razorpay" : "manual";
  const paymentOrderId = razorpayOrder?.id ?? null;

  let firstOrder = true;
  const createdOrders: any[] = [];
  for (const { product, qty } of products) {
    for (let i = 0; i < qty; i++) {
      const orderCode = "ORD-" + crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
      const lineAmount = Number(product.price) + (firstOrder ? customRequestFee : 0);
      const row = {
        order_code: orderCode,
        product_id: product.id,
        buyer_user_id: user!.id,
        seller_user_id: product.seller_user_id,
        buyer_name: user!.name,
        buyer_phone: buyerPhone,
        buyer_delivery_address: buyerDeliveryAddress,
        preferred_delivery_time: preferredDeliveryTime,
        note,
        status: "requested",
        amount: lineAmount,
        checkout_ref: checkoutRef,
        payment_status: paymentStatus,
        payment_provider: paymentProvider,
        payment_order_id: paymentOrderId,
        payment_id: null,
        paid_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        custom_request_json: customRequestJson,
        custom_request_status: customRequestStatus,
        custom_request_fee: firstOrder ? customRequestFee : 0,
      };
      const { data: inserted, error } = await admin.from("orders").insert(row).select("*").single();
      if (error) return errorJson(error.message, 500);
      createdOrders.push(inserted);
      firstOrder = false;
    }
  }

  // Preserve existing behavior: mark products sold at checkout creation.
  const productIds = [...new Set(products.map(p => p.product.id))];
  await admin.from("products").update({ status: "sold" }).in("id", productIds);

  if (razorpayOrder) {
    return json({
      checkout_ref: checkoutRef,
      orders: createdOrders,
      total,
      payment: {
        provider: "razorpay",
        key_id: rz.keyId,
        order_id: razorpayOrder.id,
        amount: razorpayOrder.amount,
        currency: razorpayOrder.currency || "INR",
        checkout_ref: checkoutRef,
      },
    }, 201);
  }
  return json({ checkout_ref: checkoutRef, orders: createdOrders, total, payment: { provider: "manual", label: "Cash on delivery" } }, 201);
}

async function handleCheckoutVerify(req: Request) {
  const { user, response } = await requireRole(req, ["customer"]);
  if (response) return response;
  const body = await readJson(req);
  const checkoutRef = asString(body.checkout_ref).trim();
  const razorpayOrderId = asString(body.razorpay_order_id).trim();
  const razorpayPaymentId = asString(body.razorpay_payment_id).trim();
  const razorpaySignature = asString(body.razorpay_signature).trim();
  if (!checkoutRef || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    return errorJson("Payment verification details are required", 400);
  }

  const admin = adminClient();
  const { data: rows, error } = await admin.from("orders").select("*").eq("checkout_ref", checkoutRef).eq("buyer_user_id", user!.id).order("id");
  if (error || !rows || rows.length === 0) return errorJson("Order not found", 404);
  if (rows[0].payment_order_id && rows[0].payment_order_id !== razorpayOrderId) return errorJson("Payment does not match this order", 400);
  if (rows[0].payment_status === "paid") return json({ ok: true, orders: rows });

  // Idempotency: if this payment_id was already recorded for this checkout, return ok.
  if (rows[0].payment_id && rows[0].payment_id === razorpayPaymentId) return json({ ok: true, orders: rows });

  const ok = await verifyRazorpaySignature(razorpayOrderId, razorpayPaymentId, razorpaySignature);
  if (!ok) return errorJson("Payment signature verification failed", 400);

  // Amount safety: verify checkout total matches stored order sum.
  const total = rows.reduce((n: number, r: any) => n + Number(r.amount || 0), 0);
  // Optional: cross-check with Razorpay order API if configured.
  const rz = razorpayConfig();
  if (rz.configured) {
    const auth = btoa(`${rz.keyId}:${rz.keySecret}`);
    const rzpRes = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(razorpayOrderId)}`, {
      headers: { "Authorization": `Basic ${auth}` },
    });
    if (rzpRes.ok) {
      const rzpOrder = await rzpRes.json();
      const expectedPaise = Math.round(total * 100);
      if (Number(rzpOrder.amount) !== expectedPaise || String(rzpOrder.currency || "INR") !== "INR") {
        return errorJson("Payment amount does not match this order", 400);
      }
    }
  }

  await admin.from("orders").update({
    payment_status: "paid",
    payment_provider: "razorpay",
    payment_id: razorpayPaymentId,
    paid_at: nowIso(),
    updated_at: nowIso(),
  }).eq("checkout_ref", checkoutRef).eq("buyer_user_id", user!.id);

  // record idempotency event
  await admin.from("payment_events").insert({
    provider: "razorpay",
    event_type: "checkout.verify",
    provider_event_id: `verify:${checkoutRef}:${razorpayPaymentId}`,
    provider_order_id: razorpayOrderId,
    provider_payment_id: razorpayPaymentId,
    checkout_ref: checkoutRef,
    payload: { checkout_ref: checkoutRef, razorpay_order_id: razorpayOrderId, razorpay_payment_id: razorpayPaymentId },
  }).select("id").maybeSingle();

  const { data: updated } = await admin.from("orders").select("*").eq("checkout_ref", checkoutRef).order("id");
  return json({ ok: true, orders: updated || [] });
}

async function handleCheckoutCancel(req: Request) {
  const { user, response } = await requireRole(req, ["customer"]);
  if (response) return response;
  const body = await readJson(req);
  const checkoutRef = asString(body.checkout_ref).trim();
  if (!checkoutRef) return errorJson("checkout_ref required", 400);
  const admin = adminClient();
  const { data: rows } = await admin.from("orders").select("*").eq("checkout_ref", checkoutRef).eq("buyer_user_id", user!.id).order("id");
  if (!rows || rows.length === 0) return errorJson("Order not found", 404);
  if (rows.some((r: any) => r.payment_status === "paid")) return errorJson("A paid order cannot be cancelled this way", 400);

  for (const row of rows) {
    await admin.from("orders").update({ status: "cancelled", payment_status: "cancelled", updated_at: nowIso() }).eq("id", row.id);
    await admin.from("products").update({ status: "active" }).eq("id", row.product_id).eq("status", "sold");
  }
  return json({ ok: true });
}

async function handleSellerCustomRequest(req: Request, orderId: number) {
  const { user, response } = await requireRole(req, ["seller"]);
  if (response) return response;
  const body = await readJson(req);
  const status = asString(body.status).trim();
  const norm: Record<string, string> = { "Pending Approval": "Pending Approval", "Accept": "Accepted", "Accepted": "Accepted", "Counter": "Countered", "Countered": "Countered", "Decline": "Declined", "Declined": "Declined" };
  const mapped = norm[status];
  if (!mapped) return errorJson("Invalid status", 400);
  const admin = adminClient();
  const { data, error } = await admin.from("orders").update({ custom_request_status: mapped, updated_at: nowIso() }).eq("id", orderId).eq("seller_user_id", user!.id).select("*").maybeSingle();
  if (error || !data) return errorJson("Order not found", 404);
  return json({ order: data });
}

// ---------- Router ----------
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return corsResponse();
  const url = new URL(req.url);
  const path = getPath(url);
  const method = req.method.toUpperCase();

  try {
    if (method === "GET" && path === "/health") return json({ ok: true, time: nowIso() });
    if (method === "GET" && path === "/payments/config") return await handlePaymentsConfig();
    if (method === "GET" && path === "/site-settings") return await handleGetSiteSettings();
    if (method === "POST" && path === "/admin/site-settings") return await handleSaveSiteSettings(req);

    if (method === "POST" && path === "/auth/login") return await handleLogin(req);
    if (method === "POST" && path === "/auth/register-customer") return await handleRegisterCustomer(req);
    if (method === "GET" && path === "/auth/me") return await handleMe(req);
    if (method === "POST" && path === "/auth/logout") return await handleLogout(req);
    if (method === "POST" && path === "/auth/forgot-password") return await handleForgotPassword(req);
    if (method === "POST" && path === "/auth/reset-password") return await handleResetPassword(req);

    if (method === "GET" && path === "/admin/invites") return await handleListInvites(req);
    if (method === "POST" && path === "/admin/invites") return await handleCreateInvite(req);
    if (method === "GET" && path === "/invites/validate") return await handleValidateInvite(url);

    if (method === "POST" && path === "/seller/signup") return await handleSellerSignup(req);

    if (method === "GET" && path === "/products") return await handleListProducts();
    const mProduct = path.match(/^\/products\/(\d+)$/);
    if (method === "GET" && mProduct) return await handleGetProduct(Number(mProduct[1]));

    if (method === "GET" && path === "/seller/products") return await handleSellerListProducts(req);
    if (method === "POST" && path === "/seller/products") return await handleSellerCreateProduct(req);
    const mSellerProductStatus = path.match(/^\/seller\/products\/(\d+)\/status$/);
    if (method === "POST" && mSellerProductStatus) return await handleSellerUpdateProductStatus(req, Number(mSellerProductStatus[1]));

    if (method === "GET" && path === "/orders") return await handleListOrders(req);
    if (method === "POST" && path === "/orders") {
      // Legacy single-item endpoint: treat as checkout-create for one item (compat)
      const body = await readJson(req);
      return await handleCheckoutCreate(new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify({ items: [{ product_id: body.product_id, quantity: 1 }], buyer_delivery_address: body.buyer_delivery_address, buyer_phone: body.buyer_phone, preferred_delivery_time: body.preferred_delivery_time, note: body.note }) }));
    }
    const mOrderStatus = path.match(/^\/orders\/(\d+)\/status$/);
    if (method === "POST" && mOrderStatus) return await handleUpdateOrderStatus(req, Number(mOrderStatus[1]));

    if (method === "POST" && path === "/checkout/create") return await handleCheckoutCreate(req);
    if (method === "POST" && path === "/checkout/verify") return await handleCheckoutVerify(req);
    if (method === "POST" && path === "/checkout/cancel") return await handleCheckoutCancel(req);

    if (method === "GET" && path === "/admin/summary") return await handleAdminSummary(req);
    if (method === "GET" && path === "/admin/users") return await handleAdminUsers(req);
    if (method === "GET" && path === "/admin/sellers") return await handleAdminSellers(req);
    if (method === "GET" && path === "/admin/products") return await handleAdminProducts(req);

    const mSellerReviews = path.match(/^\/sellers\/([^/]+)\/reviews$/);
    if (method === "GET" && mSellerReviews) return await handleListSellerReviews(mSellerReviews[1]);
    if (method === "POST" && mSellerReviews) return await handleCreateSellerReview(req, mSellerReviews[1]);

    if (method === "GET" && path === "/photo-views/status") return await handlePhotoViewStatus(req, url);
    if (method === "POST" && path === "/photo-views/mark") return await handlePhotoViewMark(req);

    const mCustomReq = path.match(/^\/seller\/orders\/(\d+)\/custom-request$/);
    if (method === "POST" && mCustomReq) return await handleSellerCustomRequest(req, Number(mCustomReq[1]));

    return errorJson("Not found", 404);
  } catch (e) {
    console.error("API error", e);
    return errorJson("Internal server error", 500);
  }
});
