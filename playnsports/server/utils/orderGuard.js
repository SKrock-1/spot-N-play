// Shared payment-binding guard for every verify path.
//
// A valid signature (or a successful browser callback) only proves "the user
// really paid THIS order" — it says nothing about what they're trying to buy
// with it. Without an explicit binding, a confirmed ₹1 order could be replayed
// at verify time to claim a ₹1500 booking (price tampering / replay).
//
// So: fetch the order back from whichever gateway created it and check the
// amount plus the identity fields the caller cares about against what the
// server is about to grant. Throws with `.status` set for the error middleware.

import { activeProviderName, payments } from './payments/index.js';
import { toPaise } from './payments/money.js';

export const assertOrderMatches = async ({
  provider,
  orderId,
  expectedAmount,
  playerId,
  match = {},
  kind,
}) => {
  let order;
  try {
    order = await payments.fetchOrder(orderId, {
      provider: provider || activeProviderName(),
    });
  } catch (err) {
    const e = new Error('Could not verify this payment with the gateway');
    e.status = err?.status === 503 ? 503 : 400;
    throw e;
  }

  if (order.status !== 'paid') {
    const err = new Error('This payment is not completed yet');
    err.status = 400;
    throw err;
  }

  // Amount is checked whenever the caller knows what the order should be.
  // Fitcoin top-ups intentionally omit it: the credit comes from the
  // gateway's authoritative amount, never from the client.
  const hasExpectedAmount =
    expectedAmount !== undefined && expectedAmount !== null && expectedAmount !== '';

  if (hasExpectedAmount && Number(order.amountPaise) !== toPaise(expectedAmount)) {
    const err = new Error('Payment amount does not match this booking');
    err.status = 409;
    throw err;
  }

  // Event orders historically used `userId`; booking orders used `playerId`.
  // Accept either, but still bind the order to the paying account.
  const notes = order.notes || {};
  const orderPlayer = notes.playerId ?? notes.userId ?? '';

  if (
    (kind && String(notes.type || '') !== String(kind)) ||
    (playerId && String(orderPlayer) !== String(playerId))
  ) {
    const err = new Error('This payment was made for a different booking');
    err.status = 400;
    throw err;
  }

  for (const [key, value] of Object.entries(match)) {
    if (String(notes[key] ?? '') !== String(value ?? '')) {
      const err = new Error('This payment was made for a different booking');
      err.status = 400;
      throw err;
    }
  }

  // Keep the legacy `amount` alias: a few callers still read it, and it makes
  // old Razorpay-shaped logs easier to compare during the migration.
  return { ...order, amount: order.amountPaise };
};

export default assertOrderMatches;
