import asyncHandler from 'express-async-handler';
import PaymentWebhookEvent from '../models/PaymentWebhookEvent.js';
import { payments } from '../utils/payments/index.js';

// POST /api/payments/webhook/:provider
//
// Mounted with express.raw() *before* the global JSON parser, because every
// gateway signs the exact bytes it sent — re-serialising req.body would
// change those bytes and break the HMAC.
export const handlePaymentWebhook = asyncHandler(async (req, res) => {
  const provider = String(req.params.provider || '').toLowerCase();
  const rawBody = Buffer.isBuffer(req.body)
    ? req.body.toString('utf8')
    : typeof req.body === 'string'
      ? req.body
      : '';

  if (!rawBody) {
    res.status(400);
    throw new Error('Empty webhook body');
  }

  // Throws on a bad signature, so nothing below runs for a forged call.
  const event = await payments.verifyWebhook(provider, {
    headers: req.headers,
    rawBody,
  });

  try {
    await PaymentWebhookEvent.updateOne(
      { provider: event.provider, eventId: event.eventId },
      {
        $setOnInsert: {
          provider: event.provider,
          eventId: event.eventId,
          type: event.type,
          status: event.status,
          orderId: event.orderId,
          paymentId: event.paymentId,
          refundId: event.refundId,
          amountPaise: event.amountPaise,
          raw: event.raw,
        },
      },
      { upsert: true }
    );
  } catch (err) {
    // A duplicate key just means the gateway retried an event we already
    // stored — acknowledge it so the gateway stops retrying. Anything else
    // is worth shouting about but must not turn into a 5xx loop.
    if (err?.code !== 11000) {
      console.error(`[payments] could not store ${provider} webhook:`, err.message);
    }
  }

  res.json({ received: true });
});
