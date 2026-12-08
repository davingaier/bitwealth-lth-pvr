import { signValrRequest } from "../_shared/valrSign.ts";
// valrClient.ts – shared VALR helper with subaccount + API-model credential support
// Used by both ef_execute_orders and ef_poll_orders.
//
// It is tolerant of currency pair formats:
//   - "BTCUSDT"  (VALR native)
//   - "BTC/USDT" (internal / DB format)
// In all cases we normalise to VALR's "BTCUSDT" when talking to the API.
//
// Credential resolution:
//   - Pass `credentials` (apiKey + apiSecret) for API-model customers whose keys
//     come from Supabase Vault via resolveCustomerCredentials().
//   - Omit / pass null to fall back to VALR_API_KEY / VALR_API_SECRET env vars
//     (existing subaccount-model path — no breaking change).

export interface ValrRequestCredentials {
  apiKey: string;
  apiSecret: string;
  customerId?: number;
}

const VALR_API_URL =
  Deno.env.get("VALR_API_URL") ??
  Deno.env.get("VALR_API_BASE") ??
  "https://api.valr.com";


// Normalise a pair like "BTC/USDT" or "btc_usdt" to VALR's "BTCUSDT"
function normalisePair(pair: string): string {
  return pair.replace("/", "").replace("_", "").toUpperCase();
}

// ---------------- Core request helper ----------------
async function valrPrivateRequest(
  method: string,
  path: string,
  body: unknown,
  subaccountId?: string | null,
  credentials?: ValrRequestCredentials | null,
) {
  const bodyString = body ? JSON.stringify(body) : "";
  const verb = method.toUpperCase();

  // 2026-11-05: secrets stay in Vault — lth_pvr.valr_sign() signs server-side; local HMAC only as rollout fallback.
  const { headers } = await signValrRequest({
    customerId: credentials?.customerId ?? null,
    subaccountId: subaccountId ?? null,
    verb,
    path,
    body: bodyString,
    localApiKey: credentials?.apiKey ?? null,
    localApiSecret: credentials?.apiSecret ?? null,
  });

  const res = await fetch(VALR_API_URL + path, {
    method: verb,
    headers,
    body: bodyString || undefined,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `VALR ${verb} ${path} failed: ${res.status} ${res.statusText} – ${text}`,
    );
  }
  return text ? JSON.parse(text) : null;
}

// ---------------- Public helpers ----------------

// 0) Get order book (public market data, no auth). NOTE: /v1/marketdata/... is the AUTHENTICATED route and
//    returns 403 without API headers — that path was used here until 2026-11-04, so every LIMIT fell back to the
//    intent price instead of the best bid/ask.
export async function getOrderBook(pair: string): Promise<{
  Asks: Array<{ price: string; quantity: string }>;
  Bids: Array<{ price: string; quantity: string }>;
}> {
  const normalised = normalisePair(pair);
  const res = await fetch(`${VALR_API_URL}/v1/public/${normalised}/orderbook`);
  
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `VALR GET /v1/public/${normalised}/orderbook failed: ${res.status} ${res.statusText} – ${text}`,
    );
  }
  
  return await res.json();
}

// 0b) LIVE order book (authenticated). The public route above is a CACHE: on 2026-12-08 it kept returning the same
//     snapshot (same LastChange) for 20+ s while the live book re-quoted every few seconds, and it showed bids our
//     own orders had already taken. Anything that sizes or prices an order must read this one; it falls back to the
//     public cache only when the signed call fails.
export async function getLiveOrderBook(
  pair: string,
  subaccountId?: string | null,
  credentials?: ValrRequestCredentials | null,
): Promise<{
  Asks: Array<{ price: string; quantity: string }>;
  Bids: Array<{ price: string; quantity: string }>;
  live: boolean;
}> {
  const p = normalisePair(pair);
  try {
    const book = await valrPrivateRequest("GET", `/v1/marketdata/${p}/orderbook`, undefined, subaccountId, credentials);
    if (book && Array.isArray(book.Asks) && Array.isArray(book.Bids)) return { ...book, live: true };
  } catch (e) {
    console.warn(`getLiveOrderBook(${p}): signed route failed, using the public cache:`, e instanceof Error ? e.message : String(e));
  }
  return { ...(await getOrderBook(pair)), live: false };
}

// 0c) VALR mark price (public market summary; refreshed every few seconds). For BTC/USDT it tracks the global price
//     (within ~0.03 % of Binance in checks on 2026-12-08). Returns null when the summary is older than `maxAgeMs`.
export async function getFreshMarkPrice(pair: string, maxAgeMs = 30_000): Promise<number | null> {
  const p = normalisePair(pair);
  try {
    const res = await fetch(`${VALR_API_URL}/v1/public/${p}/marketsummary`);
    if (!res.ok) return null;
    const j = await res.json();
    const mark = Number(j?.markPrice);
    const created = Date.parse(String(j?.created ?? ""));
    if (!(mark > 0) || !Number.isFinite(created) || Date.now() - created > maxAgeMs) return null;
    return mark;
  } catch (_e) {
    return null;
  }
}

// 1) Place LIMIT order (used by ef_execute_orders)
export async function placeLimitOrder(
  payload: {
    side: string;
    pair: string;
    price: string;
    quantity: string;
    customerOrderId?: string;
    timeInForce?: string;
    postOnly?: boolean;
  },
  subaccountId?: string | null,
  credentials?: ValrRequestCredentials | null,
) {
  const pair = normalisePair(payload.pair);
  const body = { ...payload, pair };
  return await valrPrivateRequest("POST", "/v1/orders/limit", body, subaccountId, credentials);
}

// 2) Poll order by VALR customerOrderId (we use intent_id as customerOrderId)
export async function getOrderSummaryByCustomerOrderId(
  customerOrderId: string,
  pair: string,
  subaccountId?: string | null,
  credentials?: ValrRequestCredentials | null,
) {
  const p = normalisePair(pair);
  const path =
    `/v1/orders/history/summary/customerorderid/${customerOrderId}?currencyPair=${p}`;
  return await valrPrivateRequest("GET", path, undefined, subaccountId, credentials);
}

// Optional: keep a direct poll by orderId in case other EFs use it
export async function getOrderSummaryById(
  orderId: string,
  pair: string,
  subaccountId?: string | null,
  credentials?: ValrRequestCredentials | null,
) {
  const p = normalisePair(pair);
  const path =
    `/v1/orders/history/summary/orderid/${orderId}?currencyPair=${p}`;
  return await valrPrivateRequest("GET", path, undefined, subaccountId, credentials);
}

// 3) Cancel order by VALR orderId
export async function cancelOrderById(
  orderId: string,
  pair: string,
  subaccountId?: string | null,
  credentials?: ValrRequestCredentials | null,
) {
  const p = normalisePair(pair);
  const path = `/v1/orders/orderid/${orderId}?currencyPair=${p}`;
  return await valrPrivateRequest("DELETE", path, undefined, subaccountId, credentials);
}

// 4) Place MARKET order for fallback logic in ef_poll_orders
// For BUY we treat amount as quote (USDT); for SELL we treat it as base (BTC).
// When `useQuote` is true the amount is sent as quoteAmount instead of
// baseAmount — used for USDPC sweeps that must spend an exact USDT amount.
export async function placeMarketOrder(
  pair: string,
  side: string,
  amount: string,
  customerOrderId: string,
  subaccountId?: string | null,
  credentials?: ValrRequestCredentials | null,
  useQuote = false,
) {
  const p = normalisePair(pair);
  const sideLower = side.toLowerCase();
  const body: Record<string, unknown> = {
    pair: p,
    side: sideLower,
    customerOrderId,
  };
  if (useQuote) {
    // Spend an exact quote (e.g. USDT) amount; VALR returns the base received.
    body.quoteAmount = amount;
  } else {
    // Default: baseAmount (e.g. BTC quantity); VALR uses market price for quote.
    body.baseAmount = amount;
  }

  return await valrPrivateRequest("POST", "/v1/orders/market", body, subaccountId, credentials);
}

// 5) Public market price for pair – used for fallback price checks
export async function getMarketPrice(pair: string) {
  const p = normalisePair(pair);
  const res = await fetch(`${VALR_API_URL}/v1/public/${p}/marketsummary`);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `VALR GET /v1/public/${p}/marketsummary failed: ${res.status} ${res.statusText} – ${text}`,
    );
  }
  const data = await res.json();
  const priceStr =
    data.lastTradedPrice ?? data.markPrice ?? data.askPrice ?? data.bidPrice;
  const price = Number(priceStr);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(
      `VALR market summary for ${p} did not contain a usable price`,
    );
  }
  return price;
}

// 6) Account balances — returns a map of currency -> available balance.
// Used to cap USDPC conversions against the live (settled) balance so an
// over-sized conversion order is never rejected for insufficient funds.
export async function getBalances(
  subaccountId?: string | null,
  credentials?: ValrRequestCredentials | null,
): Promise<Record<string, number>> {
  const rows = await valrPrivateRequest(
    "GET",
    "/v1/account/balances",
    undefined,
    subaccountId,
    credentials,
  );
  const out: Record<string, number> = {};
  for (const r of (rows ?? []) as Array<{ currency: string; available: string }>) {
    out[String(r.currency).toUpperCase()] = Number(r.available ?? 0);
  }
  return out;
}
