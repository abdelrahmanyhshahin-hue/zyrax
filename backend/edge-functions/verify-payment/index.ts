// =====================================================================
// ZYRAX — verify-payment (Supabase Edge Function, Deno)
// ---------------------------------------------------------------------
// The ONLY trusted payment checker. The game client NEVER grants a
// paid product on its own word: it captures the payment with the
// provider, then asks this function "did this order really complete,
// for the right product, at the right price?" Only a {verified:true}
// answer lets the client grant (exactly once, via its local ledger).
//
// Request (POST, header: Authorization: Bearer <player Supabase JWT>,
//          apikey: <project publishable/anon key>):
//   { provider: "paypal", orderId, productId }
//   { provider: "ziina", action: "create", productId, successUrl }  →
//        creates a Ziina API payment intent server-side and returns
//        { redirectUrl, intentId } (the intent id is recorded in the
//        payments table so the return visit can be verified).
//   { provider: "ziina", orderId: <intentId>, productId }           →
//        verifies that intent against the Ziina API.
//
// Secrets (Supabase dashboard → Edge Functions → Secrets — NEVER in
// client code):
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY (auto)
//   PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_ENV ("live"|"sandbox")
//   ZIINA_API_TOKEN  (ziina.com/business/connect, scope write_payment_intents)
//
// The price table below is the server's own copy — the client-sent
// price is never trusted.
// =====================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// productId → { price, currency } (must match the shop tables in the
// game). build21 (owner order 2026-12-05): packs charge AED; the four
// prestige/frame products charge USD via PayPal only. Keys are the
// CLIENT product ids the game sends in custom_id (this also fixes a
// latent mismatch: the old cos-*/frame-* keys never matched the
// client's cosmetic-*/frame-gloss-royal ids). build37 (owner decision
// 2026-12-06): the New Year 2027 frame IS sold — "frame-event-newyear"
// at $4.99 USD; a purchased copy is permanent (the 30-day expiry
// applies to the event GIFT copy only).
// build37 (PayPal audit 2026-12-06): PayPal's Orders API does not
// support AED, so pack orders arrive in USD at the game's static rate
// (1 AED = 0.2723 USD — the "≈ USD" figure printed on each card). The
// `paypal` sub-entry is what verifyPaypal checks; the top-level
// price/currency stays AED for the Ziina branch. Amounts must match
// payments.js paypalPrice exactly.
const PRODUCTS: Record<string, { price: number; currency: string; paypal?: { price: number; currency: string } }> = {
  "pack-basic": { price: 7.50, currency: "AED", paypal: { price: 2.04, currency: "USD" } },
  "pack-big": { price: 15.00, currency: "AED", paypal: { price: 4.08, currency: "USD" } },
  "pack-super": { price: 18.50, currency: "AED", paypal: { price: 5.04, currency: "USD" } },
  "pack-legendary": { price: 37.00, currency: "AED", paypal: { price: 10.08, currency: "USD" } },
  "bundle-firedrake": { price: 7.50, currency: "AED", paypal: { price: 2.04, currency: "USD" } },
  "cosmetic-mythic-sovereign": { price: 8.49, currency: "USD" },
  "cosmetic-ashen-throne": { price: 14.99, currency: "USD" },
  "frame-gloss-royal": { price: 19.99, currency: "USD" },
  "frame-event-newyear": { price: 4.99, currency: "USD" },
  "cosmetic-crown-of-embers": { price: 29.88, currency: "USD" },
};

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

async function paypalAccessToken(): Promise<string> {
  const env = Deno.env.get("PAYPAL_ENV") === "sandbox" ? "sandbox." : "";
  const id = Deno.env.get("PAYPAL_CLIENT_ID") ?? "";
  const secret = Deno.env.get("PAYPAL_CLIENT_SECRET") ?? "";
  const res = await fetch(`https://api-m.${env}paypal.com/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${id}:${secret}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error("paypal oauth failed");
  return data.access_token as string;
}

async function verifyPaypal(orderId: string, productId: string): Promise<boolean> {
  const entry = PRODUCTS[productId];
  if (entry === undefined || !orderId) return false;
  const env = Deno.env.get("PAYPAL_ENV") === "sandbox" ? "sandbox." : "";
  const token = await paypalAccessToken();
  const res = await fetch(`https://api-m.${env}paypal.com/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return false;
  const order = await res.json();
  if (order.status !== "COMPLETED") return false;
  const unit = order.purchase_units?.[0];
  if (!unit) return false;
  // The product id rides in custom_id (set by the client at createOrder).
  if (unit.custom_id && unit.custom_id !== productId) return false;
  const amount = parseFloat(unit.amount?.value ?? "NaN");
  // build37: PayPal orders for packs are placed in USD (AED is not a
  // PayPal currency) — check against the per-provider expectation
  // when one is configured; Ziina keeps the AED expectation above.
  const expect = entry.paypal ?? entry;
  return unit.amount?.currency_code === expect.currency && Math.abs(amount - expect.price) < 0.005;
}

async function ziinaCreateIntent(productId: string, successUrl: string, userId: string, admin: ReturnType<typeof createClient>) {
  const entry = PRODUCTS[productId];
  if (entry === undefined || entry.currency !== "AED") return json({ error: "unknown product" }, 400);
  const price = entry.price;
  const token = Deno.env.get("ZIINA_API_TOKEN") ?? "";
  if (!token) return json({ error: "ziina api not configured" }, 501);
  const res = await fetch("https://api-v2.ziina.com/api/payment_intent", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      amount: Math.round(price * 100), // Ziina amounts are in fils
      currency_code: "AED",
      message: `ZYRAX ${productId}`,
      success_url: successUrl,
      test: Deno.env.get("PAYPAL_ENV") === "sandbox",
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.id) return json({ error: "ziina create failed" }, 502);
  await admin.from("payments").upsert({
    order_id: data.id, user_id: userId, provider: "ziina",
    product_id: productId, amount: price, currency: "AED", status: "pending",
  });
  return json({ intentId: data.id, redirectUrl: data.redirect_url });
}

async function verifyZiina(intentId: string, productId: string): Promise<boolean> {
  const entry = PRODUCTS[productId];
  if (entry === undefined || entry.currency !== "AED" || !intentId) return false;
  const price = entry.price;
  const token = Deno.env.get("ZIINA_API_TOKEN") ?? "";
  if (!token) return false;
  const res = await fetch(`https://api-v2.ziina.com/api/payment_intent/${encodeURIComponent(intentId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return false;
  const data = await res.json();
  return data.status === "completed" &&
    Math.round(price * 100) === Number(data.amount) &&
    (data.currency_code === "AED" || data.currency_code === undefined);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  // 1) Authenticate the player from their JWT.
  const authHeader = req.headers.get("Authorization") ?? "";
  const userClient = createClient(url, anon, { global: { headers: { Authorization: authHeader } } });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) return json({ verified: false, error: "unauthorized" }, 401);
  const userId = userData.user.id;

  const admin = createClient(url, service);
  const body = await req.json().catch(() => ({}));
  const provider = String(body.provider ?? "");
  const productId = String(body.productId ?? "");

  try {
    if (provider === "ziina" && body.action === "create") {
      return await ziinaCreateIntent(productId, String(body.successUrl ?? ""), userId, admin);
    }
    const orderId = String(body.orderId ?? "");
    let verified = false;
    if (provider === "paypal") verified = await verifyPaypal(orderId, productId);
    else if (provider === "ziina") verified = await verifyZiina(orderId, productId);
    else return json({ verified: false, error: "unknown provider" }, 400);

    if (verified) {
      // Idempotent ledger: order_id is the primary key; a replay of the
      // same order simply re-confirms the same row.
      await admin.from("payments").upsert({
        order_id: orderId, user_id: userId, provider,
        product_id: productId, amount: PRODUCTS[productId].price, currency: PRODUCTS[productId].currency,
        status: "verified",
      });
    }
    return json({ verified });
  } catch (_e) {
    return json({ verified: false, error: "verify failed" }, 502);
  }
});
