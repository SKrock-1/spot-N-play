import { assertOrderMatches } from '../orderGuard.js';
import { activeProviderName, payments } from './index.js';
import { gatewayError } from './http.js';

// Controllers call this instead of re-implementing Razorpay HMAC checks.
// It accepts both the new provider-neutral field names and the legacy
// `razorpay_*` names, verifies the browser signature where the provider has
// one, then fetches the order back and binds it to the booking/amount/player.

export const readPaymentPayload = (body = {}) => {
  const orderId =
    body.orderId ||
    body.razorpayOrderId ||
    body.razorpay_order_id ||
    body.order_id ||
    body.paymentSessionId ||
    '';

  // New clients echo back the provider from the order response. Older
  // clients send only Razorpay ids, which are recognisable by their
  // `order_` prefix — infer them so the migration doesn't break a tab that
  // was opened before the deploy.
  const explicitProvider = body.provider || body.paymentProvider;
  const provider = explicitProvider
    ? String(explicitProvider).toLowerCase()
    : String(orderId).startsWith('order_')
      ? 'razorpay'
      : activeProviderName();

  return {
    provider,
    orderId,
    paymentId:
      body.paymentId ||
      body.razorpayPaymentId ||
      body.razorpay_payment_id ||
      body.payment_id ||
      null,
    signature:
      body.signature ||
      body.razorpaySignature ||
      body.razorpay_signature ||
      body.paymentSignature ||
      null,
  };
};

/**
 * Verify a browser payment callback end-to-end.
 *
 * `expectedAmount` is in rupees (the application's unit); the guard converts
 * it to paise before comparing. Returns the normalised provider order plus
 * the ids to persist on the booking.
 */
export async function confirmPayment({
  body,
  expectedAmount,
  playerId,
  kind,
  match = {},
}) {
  const payload = readPaymentPayload(body);

  if (!payload.orderId) {
    throw gatewayError('Missing payment order id', 400);
  }

  payments.verifyPaymentSignature(payload);

  const order = await assertOrderMatches({
    provider: payload.provider,
    orderId: payload.orderId,
    expectedAmount,
    playerId,
    kind,
    match,
  });

  return {
    ...payload,
    // Use the gateway's own ids. Only Razorpay signs the browser callback, so
    // for the others a client-supplied payment id proves nothing.
    orderId: order.id || payload.orderId,
    paymentId:
      order.paymentId || (payload.provider === 'razorpay' ? payload.paymentId : null) || null,
    order,
  };
}
