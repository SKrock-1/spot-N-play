import crypto from 'crypto';
import { requestJson, gatewayError, safeEqual } from './http.js';
import { rupeesString, toPaise, asPaise } from './money.js';
import { makeOrderId, notesFromZohoMeta, zohoMeta } from './normalize.js';

// Zoho Payments (India) — the lower-cost fallback once Cashfree's 0% promo
// ends. Zoho has no Node SDK, so this talks to the REST API directly.
//
//   POST /api/v1/paymentsessions          — create a hosted payment session
//   GET  /api/v1/paymentsessions/{id}     — authoritative status
//   POST /api/v1/payments/{id}/refunds    — refund a captured payment
//
// OAuth access tokens are short-lived (≈1 hour), so they are cached in memory
// and refreshed from the long-lived refresh token on demand.

export const NAME = 'zoho';

const dc = () => String(process.env.ZOHO_DC || 'in').toLowerCase();

const accountsBase = () =>
  process.env.ZOHO_ACCOUNTS_BASE || `https://accounts.zoho.${dc()}`;

const apiBase = () =>
  process.env.ZOHO_API_BASE || `https://payments.zoho.${dc()}/api/v1`;

const accountId = () => process.env.ZOHO_ACCOUNT_ID || '';

export const isConfigured = () =>
  Boolean(
    accountId() &&
      process.env.ZOHO_CLIENT_ID &&
      process.env.ZOHO_CLIENT_SECRET &&
      process.env.ZOHO_REFRESH_TOKEN
  );

// Zoho has no sandbox flag here, so treat it as real money.
export const isLive = () => true;

let tokenCache = { token: '', expiresAt: 0 };

const accessToken = async () => {
  if (!isConfigured()) {
    throw gatewayError('Zoho Payments is not configured', 503, {
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
    });
  }

  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.token;
  }

  const body = new URLSearchParams({
    refresh_token: process.env.ZOHO_REFRESH_TOKEN,
    client_id: process.env.ZOHO_CLIENT_ID,
    client_secret: process.env.ZOHO_CLIENT_SECRET,
    grant_type: 'refresh_token',
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${accountsBase()}/oauth/v2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw gatewayError(
        data.error_description || data.error || 'Could not refresh the Zoho access token',
        502,
        { providerStatus: res.status, retryable: true, providerBody: data }
      );
    }
    tokenCache = {
      token: data.access_token,
      expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
    };
    return tokenCache.token;
  } catch (err) {
    if (err.status) throw err;
    throw gatewayError('Could not reach Zoho accounts', 502, { retryable: true, cause: err });
  } finally {
    clearTimeout(timer);
  }
};

const headers = async () => ({
  Authorization: `Zoho-oauthtoken ${await accessToken()}`,
});

const mapStatus = (status) => {
  switch (String(status || '').toLowerCase()) {
    case 'succeeded':
    case 'success':
    case 'paid':
      return 'paid';
    case 'created':
    case 'initiated':
    case 'inprogress':
    case 'pending':
      return 'pending';
    case 'expired':
      return 'expired';
    case 'failed':
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    default:
      return String(status || 'created').toLowerCase();
  }
};

const unwrapSession = (payload) =>
  payload?.payments_session || payload?.data?.payments_session || payload?.data || payload || {};

const unwrapPaymentId = (session) => {
  const payments = session.payments || session.payment_details || [];
  const first = Array.isArray(payments) ? payments[0] : payments;
  return (
    first?.payment_id ||
    first?.paymentId ||
    session.payment_id ||
    session.paymentId ||
    null
  );
};

const canonical = (session, { amountPaise, notes = {}, paymentId = null } = {}) => {
  // `amountPaise` is paise; `session.amount` (when present) is rupees.
  const sessionPaise =
    session.amount !== undefined && session.amount !== null
      ? toPaise(session.amount)
      : asPaise(amountPaise);

  return {
    id: session.payments_session_id,
    provider: NAME,
    providerOrderId: session.payments_session_id,
    amountPaise: sessionPaise,
    currency: session.currency || 'INR',
    status: mapStatus(session.status),
    notes: notesFromZohoMeta(session.meta_data || notes),
    paymentId: paymentId || unwrapPaymentId(session),
    paymentSessionId: session.payments_session_id,
    checkout: {
      provider: NAME,
      accountId: accountId(),
      apiKey: process.env.ZOHO_WIDGET_API_KEY || '',
      edition: process.env.ZOHO_EDITION || 'IN',
      sessionId: session.payments_session_id,
      sdkUrl: 'https://static.zohocdn.com/zpay/zpay-js/v1/zpayments.js',
    },
    raw: session,
  };
};

export const createOrder = async ({
  amountPaise,
  currency = 'INR',
  receipt,
  notes = {},
  description,
}) => {
  const amount = asPaise(amountPaise);
  if (!Number.isFinite(amount) || amount < 100) {
    throw gatewayError('Order amount must be at least ₹1', 400);
  }

  const reference = makeOrderId(receipt, 'zh');
  const payload = await requestJson(
    `${apiBase()}/paymentsessions?account_id=${encodeURIComponent(accountId())}`,
    {
      method: 'POST',
      headers: await headers(),
      body: {
        amount: rupeesString(amount),
        currency,
        description: String(description || `spotNplay ${reference}`).slice(0, 100),
        reference_number: reference,
        meta_data: zohoMeta(notes),
      },
    }
  );

  const session = unwrapSession(payload);
  if (!session.payments_session_id) {
    throw gatewayError('Zoho did not return a payment session', 502);
  }

  return canonical(session, { amountPaise: amount, notes });
};

export const fetchOrder = async (sessionId, { paymentId = null } = {}) => {
  const payload = await requestJson(
    `${apiBase()}/paymentsessions/${encodeURIComponent(sessionId)}?account_id=${encodeURIComponent(accountId())}`,
    { headers: await headers() }
  );
  return canonical(unwrapSession(payload), { paymentId });
};

export const refund = async ({
  orderId,
  paymentId,
  amountPaise,
  notes = {},
  reason = 'Refund from spotNplay',
}) => {
  let pid = paymentId;
  if (!pid && orderId) {
    const order = await fetchOrder(orderId);
    pid = order.paymentId;
  }
  if (!pid) {
    throw gatewayError('Zoho refunds need the original payment id', 400);
  }

  const payload = await requestJson(
    `${apiBase()}/payments/${encodeURIComponent(pid)}/refunds`,
    {
      method: 'POST',
      headers: await headers(),
      body: {
        amount: rupeesString(asPaise(amountPaise)),
        currency: 'INR',
        description: String(reason).slice(0, 100),
        meta_data: zohoMeta(notes),
      },
    }
  );

  const result = payload?.refund || payload?.data?.refund || payload || {};
  return {
    id: result.refund_id || result.refundId || result.id,
    provider: NAME,
    providerRefundId: result.refund_id || result.refundId || result.id,
    paymentId: pid,
    amountPaise: toPaise(result.amount ?? asPaise(amountPaise) / 100),
    status: String(result.status || 'processed').toLowerCase(),
    raw: payload,
  };
};

// Zoho does not sign the browser callback; the authoritative check is the
// server-side session fetch in orderGuard.
export const verifyPaymentSignature = () => true;

export const verifyWebhook = async ({ headers: requestHeaders = {}, rawBody = '' }) => {
  const secret = process.env.ZOHO_WEBHOOK_SECRET;
  if (!secret) {
    throw gatewayError('Zoho webhook secret is not configured', 503);
  }

  const header = requestHeaders['x-zoho-webhook-signature'];
  if (!header) {
    throw gatewayError('Missing Zoho webhook signature', 400);
  }

  let timestamp = '';
  let signature = String(header);
  const match = String(header).match(/t=([^,]+)\s*,\s*v=([^,]+)/i);
  if (match) {
    timestamp = match[1].trim();
    signature = match[2].trim();
  }

  const signedPayload = timestamp ? `${timestamp}.${rawBody}` : rawBody;
  const expected = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');

  if (!safeEqual(expected, signature)) {
    throw gatewayError('Invalid webhook signature', 400);
  }

  // Zoho's documented tolerance is five minutes; only enforce it when the
  // header actually carried a timestamp.
  if (timestamp) {
    const age = Math.abs(Date.now() / 1000 - Number(timestamp));
    if (!Number.isFinite(age) || age > 300) {
      throw gatewayError('Webhook timestamp is outside the allowed window', 400);
    }
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw gatewayError('Invalid webhook payload', 400);
  }

  const eventType = body.event_type || body.event || 'unknown';
  const payment = body.event_object?.payment || body.payment || body.data?.payment || {};
  const refundEntity = body.event_object?.refund || body.refund || body.data?.refund || {};

  return {
    eventId:
      body.event_id ||
      body.webhook_id ||
      crypto.createHash('sha256').update(rawBody).digest('hex'),
    type: String(eventType).toLowerCase().includes('refund')
      ? 'refund.updated'
      : String(payment.status || '').toLowerCase() === 'succeeded'
        ? 'payment.succeeded'
        : `payment.${String(eventType).split('.').pop() || 'updated'}`,
    provider: NAME,
    status: mapStatus(payment.status || refundEntity.status),
    orderId: payment.payments_session_id || payment.session_id || null,
    paymentId: payment.payment_id || null,
    refundId: refundEntity.refund_id || null,
    amountPaise: toPaise(payment.amount ?? refundEntity.amount ?? 0),
    raw: body,
  };
};

export const checkoutConfig = () => ({
  provider: NAME,
  accountId: accountId(),
  apiKey: process.env.ZOHO_WIDGET_API_KEY || '',
  edition: process.env.ZOHO_EDITION || 'IN',
  sdkUrl: 'https://static.zohocdn.com/zpay/zpay-js/v1/zpayments.js',
});
