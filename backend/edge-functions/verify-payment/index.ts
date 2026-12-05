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

// productId → price in AED (must match the shop tables in the game)
const PRODUCTS: Record<string, number> = {
  "pack-basic": 7.50,
  "pack-big": 15.00,
  "pack-super": 18.50,
  "pack-legendary": 37.00,
  "bundle-firedrake": 7.50,
  "cos-crown-of-embers": 18.50,
  "cos-ashen-throne": 15.00,
  "cos-mythic-sovereign": 7.50,
  "frame-royal-radiance": 12.00,
  "frame-new-year-2027": 9.50,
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
  const price = PRODUCTS[productId];
  if (price === undefined || !orderId) return false;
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
  return unit.amount?.currency_code === "AED" && Math.abs(amount - price) < 0.005;
}

async function ziinaCreateIntent(productId: string, successUrl: string, userId: string, admin: ReturnType<typeof createClient>) {
  const price = PRODUCTS[productId];
  if (price === undefined) return json({ error: "unknown product" }, 400);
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
  const price = PRODUCTS[productId];
  if (price === undefined || !intentId) return false;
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
        product_id: productId, amount: PRODUCTS[productId], currency: "AED",
        status: "verified",
      });
    }
    return json({ verified });
  } catch (_e) {
    return json({ verified: false, error: "verify failed" }, 502);
  }
});
