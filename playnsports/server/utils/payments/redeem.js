import Payment from '../../models/Payment.js';
import PaymentRedemption from '../../models/PaymentRedemption.js';
import Subscription from '../../models/Subscription.js';
import XlMembership from '../../models/XlMembership.js';
import { gatewayError } from './http.js';

const alreadyUsed = () =>
  gatewayError(
    'This payment has already been used. Check your bookings, or contact support if something is missing.',
    409,
    { code: 'PAYMENT_ALREADY_USED' }
  );

// Checkout confirms within minutes. The limit stops old orders from being
// replayed where no order id was ever stored (Fitcoin top-ups, before the
// ledger). Razorpay reports unix seconds, Cashfree an ISO date.
const MAX_ORDER_AGE_MS = 24 * 60 * 60 * 1000;

const isTooOld = (createdAt) => {
  if (!createdAt) return false;
  const ms = typeof createdAt === 'number' ? createdAt * 1000 : Date.parse(createdAt);
  return Date.now() - ms > MAX_ORDER_AGE_MS;
};

// Orders fulfilled before the redemption ledger existed.
const usedBeforeLedger = async (orderId) => {
  const found = await Promise.all([
    Payment.exists({ 'advancePayment.razorpayOrderId': orderId }),
    Payment.exists({ 'finalPayment.razorpayOrderId': orderId }),
    XlMembership.exists({ 'payment.razorpayOrderId': orderId }),
    Subscription.exists({ 'payment.razorpayOrderId': orderId }),
  ]);
  return found.some(Boolean);
};

/**
 * Spend a confirmed order. Call this after every validation that can reject
 * the request, and immediately before granting what was paid for.
 *
 * It is deliberately never undone: a gateway order still reads "paid" after a
 * refund, so releasing it would let a refunded order be used again.
 */
export const redeemOrder = async (confirmed, { userId, kind }) => {
  const { provider, orderId, paymentId, order } = confirmed;

  if (isTooOld(order.raw?.created_at)) {
    throw gatewayError(
      'This payment is too old to confirm automatically. Please contact support.',
      409,
      { code: 'PAYMENT_TOO_OLD' }
    );
  }

  try {
    await PaymentRedemption.create({
      _id: `${provider}:${orderId}`,
      provider,
      orderId,
      paymentId,
      user: userId,
      kind,
      amountPaise: order.amountPaise,
    });
  } catch (err) {
    if (err?.code === 11000) throw alreadyUsed();
    throw err;
  }

  if (await usedBeforeLedger(orderId)) throw alreadyUsed();
};
