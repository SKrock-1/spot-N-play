import crypto from 'crypto';
import { requestJson, gatewayError, safeEqual } from './http.js';
import { rupeesNumber, toPaise, asPaise } from './money.js';
import { cashfreeTags, makeOrderId } from './normalize.js';

// Cashfree Payment Gateway (India).
//
// Notes on the API surface used here:
//   POST /pg/orders                     — create (rupees, returns payment_session_id)
//   GET  /pg/orders/{order_id}          — authoritative status
//   GET  /pg/orders/{order_id}/payments — payment id for refunds/receipts
//   POST /pg/orders/{order_id}/refunds  — refund by order id (not payment id)
//
// Amounts are converted to/from paise at this boundary so the rest of the
// application never has to care which gateway is active.

export const NAME = 'cashfree';

const mode = () =>
  String(process.env.CASHFREE_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'sandbox'))
    .toLowerCase()
    .includes('prod')
    ? 'production'
    : 'sandbox';

const apiBase = () =>
  process.env.CASHFREE_API_BASE ||
  (mode() === 'production' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg');

const appId = () => process.env.CASHFREE_APP_ID || process.env.CASHFREE_CLIENT_ID || '';
const secret = () => process.env.CASHFREE_SECRET_KEY || process.env.CASHFREE_CLIENT_SECRET || '';

export const isConfigured = () => Boolean(appId() && secret());

export const isLive = () => mode() === 'production';

// Cashfree requires this header on every call.
const DEFAULT_API_VERSION = '2026-01-01';

const headers = () => {
  if (!isConfigured()) {
    throw gatewayError('Cashfree is not configured', 503, {
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
    });
  }
  return {
    'x-client-id': appId(),
    'x-client-secret': secret(),
    'x-api-version': process.env.CASHFREE_API_VERSION || DEFAULT_API_VERSION,
  };
};

const mapStatus = (status) => {
  switch (String(status || '').toUpperCase()) {
    case 'PAID':
      return 'paid';
    case 'ACTIVE':
      return 'created';
    case 'EXPIRED':
      return 'expired';
    case 'TERMINATED':
    case 'TERMINATION_REQUESTED':
      return 'cancelled';
    default:
      return String(status || 'created').toLowerCase();
  }
};

const customerDetails = (customer = {}, notes = {}) => {
  const rawId = customer.id || notes.playerId || notes.userId || `cust_${Date.now()}`;
  const customerId = String(rawId).replace(/[^A-Za-z0-9_.@-]/g, '_').slice(0, 50);

  const digits = String(customer.phone || '').replace(/\D/g, '');
  if (digits.length < 10) {
    // Google sign-ups start without a phone, and Cashfree rejects the order.
    throw gatewayError('Please add a valid phone number to your profile before paying', 400, {
      code: 'PHONE_REQUIRED',
    });
  }
  const phone = digits.slice(-10);
  const email = String(customer.email || '').includes('@') ? String(customer.email) : '';

  return {
    customer_id: customerId,
    ...(customer.name ? { customer_name: String(customer.name).slice(0, 100) } : {}),
    customer_phone: phone,
    ...(email ? { customer_email: email.slice(0, 100) } : {}),
  };
};

const canonical = (order, { paymentId = null } = {}) => ({
  id: order.order_id,
  provider: NAME,
  providerOrderId: order.cf_order_id || order.order_id,
  amountPaise: toPaise(order.order_amount),
  currency: order.order_currency || 'INR',
  status: mapStatus(order.order_status),
  notes: order.order_tags || {},
  paymentId,
  paymentSessionId: order.payment_session_id || null,
  checkout: {
    provider: NAME,
    mode: mode(),
    paymentSessionId: order.payment_session_id || null,
    sdkUrl: 'https://sdk.cashfree.com/js/v3/cashfree.js',
  },
  raw: order,
});

export const createOrder = async ({
  amountPaise,
  currency = 'INR',
  receipt,
  notes = {},
  customer = {},
}) => {
  const amount = asPaise(amountPaise);
  if (!Number.isFinite(amount) || amount < 100) {
    throw gatewayError('Order amount must be at least ₹1', 400);
  }

  const order = await requestJson(`${apiBase()}/orders`, {
    method: 'POST',
    headers: headers(),
    body: {
      order_id: makeOrderId(receipt, 'cf'),
      order_amount: rupeesNumber(amount),
      order_currency: currency,
      order_note: `spotNplay ${String(receipt || '').slice(0, 80)}`.trim(),
      customer_details: customerDetails(customer, notes),
      order_tags: cashfreeTags(notes),
    },
  });

  return canonical(order);
};

const findPaymentId = async (orderId) => {
  try {
    const result = await requestJson(
      `${apiBase()}/orders/${encodeURIComponent(orderId)}/payments`,
      { headers: headers() }
    );
    const items = Array.isArray(result) ? result : result?.payments || [];
    const paid =
      items.find((p) => String(p.payment_status).toUpperCase() === 'SUCCESS') ||
      items.find((p) => String(p.payment_status).toUpperCase() === 'PENDING') ||
      items[0];
    return paid?.cf_payment_id ? String(paid.cf_payment_id) : null;
  } catch {
    return null;
  }
};

export const fetchOrder = async (orderId, { paymentId = null } = {}) => {
  const order = await requestJson(
    `${apiBase()}/orders/${encodeURIComponent(orderId)}`,
    { headers: headers() }
  );

  const resolvedPaymentId =
    paymentId ||
    (mapStatus(order.order_status) === 'paid' ? await findPaymentId(order.order_id) : null);

  return canonical(order, { paymentId: resolvedPaymentId });
};

export const refund = async ({
  orderId,
  amountPaise,
  refundId,
  note = 'Refund from spotNplay',
}) => {
  if (!orderId) {
    throw gatewayError('Cashfree refunds need the original order id', 400);
  }

  const result = await requestJson(
    `${apiBase()}/orders/${encodeURIComponent(orderId)}/refunds`,
    {
      method: 'POST',
      headers: headers(),
      body: {
        refund_id: String(refundId || `rf_${Date.now()}`).slice(0, 40),
        refund_amount: rupeesNumber(asPaise(amountPaise)),
        refund_note: String(note).slice(0, 100),
        refund_speed: 'STANDARD',
      },
    }
  );

  return {
    id: result.cf_refund_id || result.refund_id,
    provider: NAME,
    providerRefundId: result.cf_refund_id || result.refund_id,
    orderId,
    amountPaise: toPaise(result.refund_amount ?? asPaise(amountPaise) / 100),
    status: String(result.refund_status || 'processed').toLowerCase(),
    raw: result,
  };
};

// Cashfree does not sign the browser callback; the authoritative check is the
// server-side order fetch in orderGuard. This no-op keeps the controller
// contract identical across providers.
export const verifyPaymentSignature = () => true;

export const verifyWebhook = async ({ headers: requestHeaders = {}, rawBody = '' }) => {
  const webhookSecret =
    process.env.CASHFREE_WEBHOOK_SECRET || process.env.CASHFREE_SECRET_KEY || process.env.CASHFREE_CLIENT_SECRET;
  if (!webhookSecret) {
    throw gatewayError('Cashfree webhook secret is not configured', 503);
  }

  const signature = requestHeaders['x-webhook-signature'];
  const timestamp = requestHeaders['x-webhook-timestamp'];
  if (!signature || !timestamp) {
    throw gatewayError('Missing Cashfree webhook signature', 400);
  }

  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${timestamp}${rawBody}`)
    .digest('base64');

  if (!safeEqual(expected, signature)) {
    throw gatewayError('Invalid webhook signature', 400);
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw gatewayError('Invalid webhook payload', 400);
  }

  const type = body.type || body.event_type || 'unknown';
  const order = body.data?.order || {};
  const payment = body.data?.payment || {};
  const refundEntity = body.data?.refund || {};

  const isPaid =
    String(type).toUpperCase() === 'PAYMENT_SUCCESS_WEBHOOK' ||
    String(payment.payment_status || '').toUpperCase() === 'SUCCESS';

  return {
    eventId:
      body.event_id ||
      body.id ||
      crypto.createHash('sha256').update(rawBody).digest('hex'),
    type: String(type).toUpperCase().startsWith('REFUND')
      ? 'refund.updated'
      : isPaid
        ? 'payment.succeeded'
        : String(type).toUpperCase().startsWith('PAYMENT')
          ? 'payment.updated'
          : String(type).toLowerCase(),
    provider: NAME,
    status: isPaid ? 'paid' : String(payment.payment_status || 'unknown').toLowerCase(),
    orderId: order.order_id || payment.order_id || null,
    paymentId: payment.cf_payment_id ? String(payment.cf_payment_id) : null,
    refundId: refundEntity.cf_refund_id ? String(refundEntity.cf_refund_id) : null,
    amountPaise: toPaise(payment.payment_amount ?? order.order_amount ?? 0),
    raw: body,
  };
};

export const checkoutConfig = () => ({
  provider: NAME,
  mode: mode(),
  sdkUrl: 'https://sdk.cashfree.com/js/v3/cashfree.js',
});
