import mongoose from 'mongoose';

// One row per gateway order that has been exchanged for something (a booking,
// Fitcoins, a membership...). `_id` is "<provider>:<orderId>", so MongoDB's
// built-in unique _id index makes a second redemption impossible, even when
// two verify calls race.
const paymentRedemptionSchema = new mongoose.Schema(
  {
    _id: String,
    provider: { type: String, required: true },
    orderId: { type: String, required: true },
    paymentId: String,
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    kind: String,
    amountPaise: Number,
  },
  { timestamps: true }
);

export default mongoose.model('PaymentRedemption', paymentRedemptionSchema);
