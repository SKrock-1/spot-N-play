import asyncHandler from 'express-async-handler';
import mongoose from 'mongoose';
import Ground from '../models/Ground.js';
import Subscription from '../models/Subscription.js';
import { buildGroundPlans } from './xlArenaController.js';
import { awardForPayment } from '../services/fitService.js';
import {
  getMySubscriptions,
  getSubscriptionById,
  verifySubscriptionPass,
  createSubscription,
} from '../services/subscriptionService.js';
import { payments, orderResponse } from '../utils/payments/index.js';
import { confirmPayment } from '../utils/payments/confirm.js';
import { redeemOrder } from '../utils/payments/redeem.js';

/**
 * @desc    Get all subscriptions & memberships for the logged-in user
 * @route   GET /api/subscriptions/my (or GET /api/subscriptions/my-subscriptions)
 * @access  Private (Authenticated users)
 */
export const getMySubscriptionsHandler = asyncHandler(async (req, res) => {
  const result = await getMySubscriptions(req.user._id);
  res.json({
    success: true,
    ...result,
  });
});

/**
 * @desc    Get details of a single subscription/membership
 * @route   GET /api/subscriptions/:id
 * @access  Private (Authenticated users)
 */
export const getSubscriptionByIdHandler = asyncHandler(async (req, res) => {
  const subscription = await getSubscriptionById(req.user._id, req.params.id);
  if (!subscription) {
    res.status(404);
    throw new Error('Subscription or membership not found');
  }

  res.json({
    success: true,
    subscription,
  });
});

const CATEGORIES = Subscription.schema.path('category').enumValues;

const billingCycleFor = (months) =>
  ({ 1: 'monthly', 3: 'quarterly', 12: 'annual' })[months] || 'custom';

// Price and validity come from the venue's own plans. The client only says
// which venue and which plan; any price or duration it sends is ignored.
const resolvePlan = async ({ groundId, planName, category = 'general' }) => {
  const reject = (message, status) => Object.assign(new Error(message), { status });

  if (!mongoose.isValidObjectId(groundId)) throw reject('A valid venue is required', 400);
  if (!CATEGORIES.includes(category)) throw reject('Unknown membership category', 400);

  const ground = await Ground.findById(groundId);
  if (!ground) throw reject('Venue not found', 404);
  if (ground.venueMode !== 'live') {
    throw reject('Membership opens once the venue goes live', 403);
  }

  const name = String(planName || '').trim();
  const plan = buildGroundPlans(ground).find((p) => p.name === name);
  if (!plan) throw reject('Unknown membership plan', 400);

  return { ground, plan, category };
};

/**
 * @desc    Create payment order for direct subscription
 * @route   POST /api/subscriptions/order
 * @access  Private
 */
export const createSubscriptionOrderHandler = asyncHandler(async (req, res) => {
  const { ground, plan, category } = await resolvePlan(req.body);

  const order = await payments.createOrder({
    amountPaise: Math.round(plan.price * 100),
    currency: 'INR',
    receipt: `sub_${Date.now()}`,
    notes: {
      userId: req.user._id.toString(),
      playerId: req.user._id.toString(),
      planName: plan.name,
      category,
      groundId: ground._id.toString(),
      type: 'direct_subscription',
    },
    customer: {
      id: req.user._id.toString(),
      name: req.user.name,
      email: req.user.email,
      phone: req.user.phone,
    },
  });

  res.json({
    ...orderResponse(order),
    amount: plan.price,
    planName: plan.name,
  });
});

/**
 * @desc    Verify payment and activate subscription
 * @route   POST /api/subscriptions/verify
 * @access  Private
 */
export const verifySubscriptionPaymentHandler = asyncHandler(async (req, res) => {
  const { ground, plan, category } = await resolvePlan(req.body);
  const name = plan.name;

  const confirmed = await confirmPayment({
    body: req.body,
    expectedAmount: plan.price,
    playerId: req.user._id,
    kind: 'direct_subscription',
    match: { planName: name, category, groundId: String(ground._id) },
  });
  await redeemOrder(confirmed, { userId: req.user._id, kind: 'direct_subscription' });

  const paidAmount = plan.price;
  const startDate = new Date();
  const expiresAt = new Date(startDate.getTime() + plan.validityDays * 24 * 60 * 60 * 1000);
  const timeSlot = req.body.metadata?.timeSlot;

  const subscription = await createSubscription({
    user: req.user._id,
    ground: ground._id,
    category,
    planName: name,
    billingCycle: billingCycleFor(plan.months),
    price: paidAmount,
    currency: 'INR',
    startDate,
    expiresAt,
    status: 'active',
    payment: {
      razorpayOrderId: confirmed.orderId,
      razorpayPaymentId: confirmed.paymentId || '',
      paymentStatus: 'paid',
    },
    metadata: timeSlot ? { timeSlot: String(timeSlot).slice(0, 60) } : {},
  });

  if (paidAmount > 0) {
    try {
      await awardForPayment({
        userId: req.user._id,
        amountPaid: paidAmount,
        bookingId: subscription._id,
        isMembership: true,
        note: `Membership pass — ${name}`,
      });
    } catch (fitErr) {
      console.error('Failed to award Fit Points for membership payment:', fitErr?.message);
    }
  }

  res.status(201).json({
    success: true,
    message: 'Subscription payment verified and activated successfully ✅',
    subscription,
  });
});

/**
 * @desc    Create a new direct subscription record without payment
 * @route   POST /api/subscriptions
 * @access  Admin
 */
export const createSubscriptionHandler = asyncHandler(async (req, res) => {
  const {
    groundId,
    category = 'general',
    planName,
    billingCycle = 'monthly',
    price,
    validityDays = 30,
    features = [],
    metadata = {},
  } = req.body;

  if (!planName) {
    res.status(400);
    throw new Error('Plan name is required');
  }

  if (price === undefined || Number(price) < 0) {
    res.status(400);
    throw new Error('A valid price is required');
  }

  const startDate = new Date();
  const expiresAt = new Date(startDate.getTime() + Number(validityDays) * 24 * 60 * 60 * 1000);

  const subscription = await createSubscription({
    user: req.user._id,
    ground: groundId || null,
    category,
    planName: planName.trim(),
    billingCycle,
    price: Number(price),
    currency: 'INR',
    startDate,
    expiresAt,
    status: 'active',
    features,
    metadata,
  });

  res.status(201).json({
    success: true,
    message: 'Subscription created successfully ✅',
    subscription,
  });
});

/**
 * @desc    Verify a membership or subscription pass by ID (public/vendor check-in)
 * @route   GET /api/subscriptions/verify-pass/:id
 * @access  Public / Gate Staff
 */
export const verifyPassHandler = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!id) {
    res.status(400);
    throw new Error('Pass ID is required');
  }

  try {
    const pass = await verifySubscriptionPass(id);
    res.json({
      success: true,
      pass,
    });
  } catch (err) {
    res.status(404);
    throw new Error(err.message || 'Pass not found or invalid');
  }
});

export default {
  getMySubscriptionsHandler,
  getSubscriptionByIdHandler,
  verifyPassHandler,
  createSubscriptionOrderHandler,
  verifySubscriptionPaymentHandler,
  createSubscriptionHandler,
};
