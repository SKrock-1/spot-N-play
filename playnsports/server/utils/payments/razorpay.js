import crypto from 'crypto';
import { getRazorpay } from '../razorpay.js';
import { requestJson, gatewayError, safeEqual } from './http.js';
import { asPaise } from './money.js';
import { normalizeNotes } from './normalize.js';

// Razorpay keeps its existing SDK integration — this module only wraps it in
// the canonical order shape every other provider returns. That way the same
// controllers and the same order guard work before, during, and after the
// Cashfree migration.

export const NAME = 'razorpay';

export const isConfigured = () =>
  Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);

export const isLive = () => String(process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_live');

const client = () => {
  if (!isConfigured()) {
    throw gatewayError('Razorpay is not configured', 503, {
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
    });
  }
  return getRazorpay();
};

const mapStatus = (status) => {
  switch (status) {
    case 'paid':
      return 'paid';
    case 'attempted':
      return 'pending';
    case 'created':
      return 'created';
    default:
      return status || 'created';
  }
};

const canonical = (order, { paymentId = null } = {}) => ({
  id: order.id,
  provider: NAME,
  providerOrderId: order.id,
  amountPaise: Number(order.amount || 0),
  currency: order.currency || 'INR',
  status: mapStatus(order.status),
  notes: order.notes || {},
  paymentId: paymentId || order.payment_id || null,
  checkout: {
    provider: NAME,
    keyId: process.env.RAZORPAY_KEY_ID,
    mode: String(process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_live') ? 'live' : 'test',
    sdkUrl: 'https://checkout.razorpay.com/v1/checkout.js',
  },
  raw: order,
});

export const createOrder = async ({
  amountPaise,
  currency = 'INR',
  receipt,
  notes = {},
}) => {
  const amount = asPaise(amountPaise);
  if (!Number.isFinite(amount) || amount < 100) {
    throw gatewayError('Order amount must be at least ₹1', 400);
  }

  const order = await client().orders.create({
    amount,
    currency,
    receipt: String(receipt || `ord_${Date.now()}`).slice(0, 40),
    notes: normalizeNotes(notes),
  });

  return canonical(order);
};

const findPaymentId = async (orderId) => {
  try {
    const result = await client().orders.fetchPayments(orderId);
    const items = Array.isArray(result) ? result : result?.items || [];
    const paid =
      items.find((p) => p.status === 'captured') ||
      items.find((p) => p.status === 'authorized') ||
      items[0];
    return paid?.id || null;
  } catch {
    return null;
  }
};

export const fetchOrder = async (orderId, { paymentId = null } = {}) => {
  const order = await client().orders.fetch(orderId);
  const resolvedPaymentId =
    paymentId || (order.status === 'paid' ? await findPaymentId(orderId) : null);
  return canonical(order, { paymentId: resolvedPaymentId });
};

export const refund = async ({
  orderId,
  paymentId,
  amountPaise,
  notes = {},
  reason = 'Refund from spotNplay',
}) => {
  const pid = paymentId || (orderId ? await findPaymentId(orderId) : null);
  if (!pid) {
    throw gatewayError('Razorpay refunds need the original payment id', 400);
  }

  const result = await client().payments.refund(pid, {
    amount: asPaise(amountPaise),
    notes: normalizeNotes(notes),
    speed: 'normal',
  });

  return {
    id: result.id,
    provider: NAME,
    providerRefundId: result.id,
    paymentId: pid,
    amountPaise: Number(result.amount || asPaise(amountPaise)),
    status: result.status || 'processed',
    raw: result,
  };
};

export const verifyPaymentSignature = ({ orderId, paymentId, signature }) => {
  if (!orderId || !paymentId || !signature) {
    throw gatewayError('Missing Razorpay payment verification fields', 400);
  }
  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  if (!safeEqual(expected, signature)) {
    throw gatewayError('Payment verification failed', 400);
  }
  return true;
};

export const verifyWebhook = async ({ headers = {}, rawBody = '' }) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
  if (!secret) {
    throw gatewayError('Razorpay webhook secret is not configured', 503);
  }

  const signature = headers['x-razorpay-signature'];
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  if (!signature || !safeEqual(expected, signature)) {
    throw gatewayError('Invalid webhook signature', 400);
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw gatewayError('Invalid webhook payload', 400);
  }

  const eventType = body.event || 'unknown';
  const payment = body.payload?.payment?.entity;
  const refundEntity = body.payload?.refund?.entity;

  if (eventType.startsWith('payment.') && payment) {
    return {
      eventId: body.id || crypto.createHash('sha256').update(rawBody).digest('hex'),
      type: eventType === 'payment.captured' ? 'payment.succeeded' : `payment.${eventType.split('.')[1] || 'updated'}`,
      provider: NAME,
      status: eventType === 'payment.captured' ? 'paid' : eventType === 'payment.failed' ? 'failed' : 'pending',
      orderId: payment.order_id || null,
      paymentId: payment.id || null,
      amountPaise: Number(payment.amount || 0),
      raw: body,
    };
  }

  if (eventType.startsWith('refund.') && refundEntity) {
    return {
      eventId: body.id || crypto.createHash('sha256').update(rawBody).digest('hex'),
      type: 'refund.updated',
      provider: NAME,
      status: refundEntity.status || 'processed',
      orderId: null,
      paymentId: refundEntity.payment_id || null,
      refundId: refundEntity.id || null,
      amountPaise: Number(refundEntity.amount || 0),
      raw: body,
    };
  }

  return {
    eventId: body.id || crypto.createHash('sha256').update(rawBody).digest('hex'),
    type: eventType,
    provider: NAME,
    status: 'unknown',
    orderId: null,
    paymentId: null,
    amountPaise: 0,
    raw: body,
  };
};

export const checkoutConfig = () => ({
  provider: NAME,
  keyId: process.env.RAZORPAY_KEY_ID,
  mode: String(process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_live') ? 'live' : 'test',
  sdkUrl: 'https://checkout.razorpay.com/v1/checkout.js',
});

export { requestJson };
