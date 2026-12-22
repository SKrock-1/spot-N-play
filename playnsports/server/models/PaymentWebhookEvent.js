import mongoose from 'mongoose';

// Append-only log of verified gateway webhooks. Fulfilment still happens in
// the verify endpoints (the browser callback), so this collection exists for
// reconciliation and support: if a player says they paid but never landed back
// on the site, this tells us what the gateway actually reported.
const paymentWebhookEventSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true },
    eventId: { type: String, required: true },
    type: String,
    status: String,
    orderId: String,
    paymentId: String,
    refundId: String,
    amountPaise: Number,
    raw: mongoose.Schema.Types.Mixed,
  },
  { timestamps: true }
);

// The same webhook is retried by every gateway until it gets a 2xx, so the
// pair has to be unique to keep replays from piling up.
paymentWebhookEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });
paymentWebhookEventSchema.index({ orderId: 1 });

export default mongoose.model('PaymentWebhookEvent', paymentWebhookEventSchema);
