import { corsResponse, errorJson, json } from "../_shared/cors.ts";
import { adminClient } from "../_shared/supabase.ts";

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyWebhookSignature(rawBody: string, signature: string, secret: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const expected = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(expected, signature);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return corsResponse();
  if (req.method !== "POST") return errorJson("Method not allowed", 405);

  const secret = Deno.env.get("RAZORPAY_WEBHOOK_SECRET")?.trim() || "";
  if (!secret) return errorJson("Webhook not configured", 503);

  const signature = req.headers.get("x-razorpay-signature") || "";
  const rawBody = await req.text();
  const ok = await verifyWebhookSignature(rawBody, signature, secret);
  if (!ok) return errorJson("Invalid webhook signature", 400);

  let event: any;
  try { event = JSON.parse(rawBody); } catch { return errorJson("Invalid JSON", 400); }

  const eventId = String(event?.id || "");
  const eventType = String(event?.event || "");
  const payment = event?.payload?.payment?.entity;
  const orderId = payment?.order_id ? String(payment.order_id) : null;
  const paymentId = payment?.id ? String(payment.id) : null;
  const checkoutRef = payment?.notes?.checkout_ref ? String(payment.notes.checkout_ref) : null;

  const admin = adminClient();

  // Idempotency
  if (eventId) {
    const { data: existing } = await admin.from("payment_events").select("id").eq("provider", "razorpay").eq("provider_event_id", eventId).maybeSingle();
    if (existing) return json({ ok: true, duplicate: true });
  }

  // Record event
  await admin.from("payment_events").insert({
    provider: "razorpay",
    event_type: eventType,
    provider_event_id: eventId || null,
    provider_order_id: orderId,
    provider_payment_id: paymentId,
    checkout_ref: checkoutRef,
    payload: event,
  });

  // Reconcile paid events
  if (paymentId && orderId && (eventType === "payment.captured" || eventType === "order.paid")) {
    let q = admin.from("orders").update({
      payment_status: "paid",
      payment_provider: "razorpay",
      payment_id: paymentId,
      paid_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq("payment_order_id", orderId).neq("payment_status", "paid");
    if (checkoutRef) q = q.eq("checkout_ref", checkoutRef);
    await q;
  }

  if (paymentId && orderId && eventType === "payment.failed") {
    // Do not cancel orders automatically (could be retried); record only.
    console.log("Razorpay payment failed", { orderId, paymentId, checkoutRef });
  }

  return json({ ok: true });
});
