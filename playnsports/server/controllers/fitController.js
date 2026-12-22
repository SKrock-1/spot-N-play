import asyncHandler from 'express-async-handler';
import User from '../models/User.js';
import FitTransaction from '../models/FitTransaction.js';
import {
  ensureReferralCode, creditUser, getEconomy,
  INVITE_SIGNUP_FITPOINTS, INVITE_FIRSTBOOKING_FITPOINTS,
} from '../services/fitService.js';
import { payments, orderResponse } from '../utils/payments/index.js';
import { confirmPayment } from '../utils/payments/confirm.js';
import { redeemOrder } from '../utils/payments/redeem.js';

// GET /api/users/fit/wallet — balances, invite stats, recent history
const getMyWallet = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id);
  await ensureReferralCode(user);
  res.json(await getEconomy(req.user._id));
});

// POST /api/users/fit/apply-referral { code } — one shot, self-only
const applyReferral = asyncHandler(async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  if (!code) {
    res.status(400);
    throw new Error('Enter an invite code');
  }
  const user = await User.findById(req.user._id);
  if (user.referredBy) {
    res.status(400);
    throw new Error('You have already used an invite code');
  }
  const inviter = await User.findOne({ referralCode: code });
  if (!inviter) {
    res.status(404);
    throw new Error('Invalid invite code');
  }
  if (String(inviter._id) === String(user._id)) {
    res.status(400);
    throw new Error("You can't use your own code");
  }
  user.referredBy = inviter._id;
  await user.save();

  // Welcome bonus to the new player: user gets Fit Points only (not Fitcoin)
  await creditUser({
    userId: user._id,
    type: 'earn_welcome',
    fitcoin: 0,
    fitPoints: INVITE_SIGNUP_FITPOINTS,
    relatedUser: inviter._id,
    note: 'Welcome bonus for using an invite code',
  });
  await FitTransaction.create({
    user: inviter._id,
    type: 'earn_invite_signup',
    fitcoin: 0,
    fitPoints: 0,
    relatedUser: user._id,
    note: `${user.name} joined with your code`,
  });

  res.json({
    message: `Welcome bonus ${INVITE_SIGNUP_FITPOINTS} Fit Points added 🎉`,
    invitedBy: { _id: inviter._id, name: inviter.name },
    ...(await getEconomy(user._id)),
  });
});

// GET /api/users/fit/invite — code, share link, invited friends + earnings
const getInviteInfo = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id);
  const code = await ensureReferralCode(user);
  const invited = await User.find({ referredBy: req.user._id })
    .select('name avatar createdAt totalEarnedFitPoints')
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  const rewarded = await User.countDocuments({ referredBy: req.user._id, referralRewardGiven: true });
  const earned = await FitTransaction.aggregate([
    { $match: { user: req.user._id, type: { $in: ['earn_invite_booking'] } } },
    { $group: { _id: null, fitPoints: { $sum: '$fitPoints' }, count: { $sum: 1 } } },
  ]);
  // The link a friend taps: must be the REAL signup route (/register —
  // there is no /signup route) on the configured frontend origin.
  const origin = (process.env.CLIENT_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '');
  const inviteLink = `${origin}/register?ref=${code}`;
  res.json({
    referralCode: code,
    inviteLink,
    rules: {
      signupBonus: INVITE_SIGNUP_FITPOINTS,
      firstBookingBonus: INVITE_FIRSTBOOKING_FITPOINTS,
    },
    invitedCount: invited.length,
    rewardedCount: rewarded,
    earnedFitPoints: earned[0]?.fitPoints || 0,
    invited: invited.map((u) => ({
      _id: u._id,
      name: u.name,
      avatar: u.avatar || '',
      joinedAt: u.createdAt,
    })),
  });
});

// POST /api/users/fit/create-order — Buy Fitcoins with real money (1 fitcoin = 1 rupee)
const createFitcoinOrder = asyncHandler(async (req, res) => {
  const amount = Math.round(Number(req.body.amount) || 0);
  if (amount < 10) {
    res.status(400);
    throw new Error('Minimum purchase is ₹10 (10 Fitcoins)');
  }

  // 1 Fitcoin = 1 Rupee
  const fitcoins = amount;
  const allowDummy =
    process.env.ALLOW_DUMMY_PAYMENTS === 'true' && process.env.NODE_ENV !== 'production';

  try {
    const order = await payments.createOrder({
      amountPaise: amount * 100,
      currency: 'INR',
      receipt: `fc_${Date.now()}_${req.user._id.toString().slice(-4)}`,
      notes: {
        userId: req.user._id.toString(),
        playerId: req.user._id.toString(),
        type: 'buy_fitcoin',
        fitcoins: String(fitcoins),
      },
      customer: {
        id: req.user._id.toString(),
        name: req.user.name,
        email: req.user.email,
        phone: req.user.phone,
      },
    });

    return res.json({ ...orderResponse(order), amount, fitcoins });
  } catch (err) {
    if (!allowDummy) {
      res.status(err.status || 502);
      throw new Error(err.message || 'Could not start the payment');
    }
    console.warn('[fit] no live gateway — issuing a dev-only test order:', err.message);
  }

  // Development-only fallback when no gateway is configured. Verification
  // re-checks ALLOW_DUMMY_PAYMENTS, so this can never mint coins in prod.
  res.json({
    orderId: `test_fc_order_${Date.now()}`,
    amount,
    fitcoins,
    currency: 'INR',
    keyId: 'rzp_test_spotnplay',
    provider: 'dummy',
    isTest: true,
  });
});

// POST /api/users/fit/verify-payment — verify real money purchase and credit Fitcoins
const verifyFitcoinPayment = asyncHandler(async (req, res) => {
  const isDevDummy = String(
    req.body.razorpayOrderId || req.body.orderId || req.body.razorpay_order_id || ''
  ).startsWith('test_fc_order_');

  let fitcoinsToCredit;
  let confirmed = null;

  if (isDevDummy) {
    if (process.env.ALLOW_DUMMY_PAYMENTS !== 'true' || process.env.NODE_ENV === 'production') {
      res.status(400);
      throw new Error('Invalid payment order');
    }
    fitcoinsToCredit = Math.round(Number(req.body.amount) || 0);
  } else {
    // Never credit a client-supplied amount: fetch the order server-side and
    // credit exactly what was actually paid.
    confirmed = await confirmPayment({
      body: req.body,
      playerId: req.user._id,
      kind: 'buy_fitcoin',
    });
    fitcoinsToCredit = Math.round(confirmed.order.amountPaise / 100);
  }

  if (!Number.isFinite(fitcoinsToCredit) || fitcoinsToCredit <= 0) {
    res.status(400);
    throw new Error('Invalid purchase amount');
  }

  if (confirmed) {
    await redeemOrder(confirmed, { userId: req.user._id, kind: 'buy_fitcoin' });
  }

  // 1 Fitcoin = 1 Rupee: user gets Fitcoins directly into their wallet
  await User.updateOne(
    { _id: req.user._id },
    { $inc: { fitcoin: fitcoinsToCredit, totalEarnedFitcoin: fitcoinsToCredit } }
  );

  await FitTransaction.create({
    user: req.user._id,
    type: 'buy_fitcoin',
    fitcoin: fitcoinsToCredit,
    fitPoints: 0,
    amountPaid: fitcoinsToCredit,
    note: `Direct purchase of ${fitcoinsToCredit} Fitcoins (1 ₹ = 1 FC)`,
  });

  const updatedEconomy = await getEconomy(req.user._id);

  res.json({
    success: true,
    message: `Successfully purchased ${fitcoinsToCredit} Fitcoins! 🪙`,
    fitcoinsAdded: fitcoinsToCredit,
    ...updatedEconomy,
  });
});

export {
  getMyWallet,
  applyReferral,
  getInviteInfo,
  createFitcoinOrder,
  verifyFitcoinPayment,
};
