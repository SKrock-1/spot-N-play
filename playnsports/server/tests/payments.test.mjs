// Payment safety tests. Run: node --test tests/payments.test.mjs
// No database, no network: gateway calls and model methods are stubbed.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

Object.assign(process.env, {
  NODE_ENV: 'test',
  JWT_SECRET: 'test-secret',
  ALLOW_DUMMY_PAYMENTS: 'false',
  PAYMENT_PROVIDER: 'cashfree',
  PAYMENT_FALLBACK_PROVIDERS: 'razorpay',
  CASHFREE_ENV: 'sandbox',
  CASHFREE_APP_ID: 'app',
  CASHFREE_SECRET_KEY: 'cf-secret',
  RAZORPAY_KEY_ID: 'rzp_live_x',
  RAZORPAY_KEY_SECRET: 'rzp-secret',
});
delete process.env.CASHFREE_API_VERSION;
delete process.env.CASHFREE_API_BASE;
delete process.env.CASHFREE_WEBHOOK_SECRET;
mongoose.set('bufferCommands', false); // an unstubbed query fails at once

const load = async (p) => (await import(p)).default;
const User = await load('../models/User.js');
const Ground = await load('../models/Ground.js');
const Payment = await load('../models/Payment.js');
const XlMembership = await load('../models/XlMembership.js');
const Subscription = await load('../models/Subscription.js');
const FitTransaction = await load('../models/FitTransaction.js');
const PaymentRedemption = await load('../models/PaymentRedemption.js');
const { payments } = await import('../utils/payments/index.js');
const { confirmPayment } = await import('../utils/payments/confirm.js');
const { verifyFitcoinPayment } = await import('../controllers/fitController.js');
const subscriptionRoutes = await load('../routes/subscriptionRoutes.js');
const { errorHandler } = await import('../middleware/errorMiddleware.js');

const realFetch = globalThis.fetch;
const PLAYER = '64b000000000000000000001';
const VENUE = '64b0000000000000000000aa';
const customer = { id: PLAYER, name: 'P', email: 'p@example.com', phone: '+91 98765 43210' };

let calls, orders, ledger, credited, createStatus, role, legacyUsed, savedSubs;

// Minimal chainable, awaitable query.
const query = (value) => {
  const q = { then: (ok, no) => Promise.resolve(value).then(ok, no) };
  for (const m of ['select', 'populate', 'sort', 'lean', 'session', 'limit']) q[m] = () => q;
  return q;
};

beforeEach(() => {
  calls = []; orders = {}; ledger = new Set(); credited = []; savedSubs = [];
  createStatus = 200; role = 'player'; legacyUsed = false;
  process.env.PAYMENT_PROVIDER = 'cashfree';

  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
    calls.push({ url: String(url), headers: init.headers, body: init.body && JSON.parse(init.body) });
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    if (init.method === 'POST') {
      if (createStatus !== 200) return reply(createStatus, { message: 'gateway down' });
      const b = JSON.parse(init.body);
      orders[b.order_id] = { ...b, order_status: 'ACTIVE', payment_session_id: 'sess' };
      return reply(200, orders[b.order_id]);
    }
    const id = decodeURIComponent(String(url).split('/orders/')[1].split('/')[0]);
    if (String(url).endsWith('/payments')) return reply(200, [{ payment_status: 'SUCCESS', cf_payment_id: `real_${id}` }]);
    return orders[id] ? reply(200, orders[id]) : reply(404, { message: 'not found' });
  };

  PaymentRedemption.create = async (doc) => {
    if (ledger.has(doc._id)) throw Object.assign(new Error('dup'), { code: 11000 });
    ledger.add(doc._id);
  };
  for (const M of [XlMembership, Subscription]) M.exists = async () => null;
  Payment.exists = async () => (legacyUsed ? { _id: 1 } : null);
  User.updateOne = async (_f, u) => { credited.push(u.$inc?.fitcoin || 0); return {}; };
  User.findById = () => query({ _id: PLAYER, role, name: 'P', email: 'p@example.com', phone: '9876543210', fitcoin: 0, fitPoints: 0 });
  User.findByIdAndUpdate = () => query({ _id: PLAYER, fitcoin: 0, fitPoints: 0 });
  FitTransaction.create = async () => ({});
  Ground.findById = () => query({
    _id: VENUE, venueMode: 'live',
    customSubscriptionPricing: { oneMonth: 900, yearly: 5000 },
  });
  Subscription.create = async (d) => { savedSubs.push(d); return { _id: 'sub1' }; };
  Subscription.findById = () => query({ _id: 'sub1', ...savedSubs.at(-1) });
});

const paidOrder = (id, rupees, tags) => {
  orders[id] = { order_id: id, order_amount: rupees, order_status: 'PAID', order_tags: { playerId: PLAYER, ...tags } };
};

const run = (handler, body) => new Promise((resolve) => {
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    json(d) { resolve({ status: this.statusCode, data: d }); },
  };
  handler({ body, params: {}, user: { _id: PLAYER } }, res, (err) => resolve({ status: err.status || res.statusCode, err }));
});

const app = express();
app.use(express.json());
app.use('/subscriptions', subscriptionRoutes);
app.use(errorHandler);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(() => { server.close(); server.closeAllConnections(); globalThis.fetch = realFetch; });

const post = async (path, body) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/subscriptions${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt.sign({ id: PLAYER }, process.env.JWT_SECRET)}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};

test('Cashfree order sends the API version, phone and rupee amount', async () => {
  const order = await payments.createOrder({ amountPaise: 150050, receipt: 'r1', notes: { type: 'x' }, customer });
  assert.equal(order.amountPaise, 150050);
  assert.equal(calls[0].headers['x-api-version'], '2026-01-01');
  assert.equal(calls[0].body.order_amount, 1500.5);
  assert.equal(calls[0].body.customer_details.customer_phone, '9876543210');
});

test('missing phone gives a clear 400 and never reaches a gateway', async () => {
  await assert.rejects(
    payments.createOrder({ amountPaise: 1000, customer: { ...customer, phone: '' } }),
    (e) => e.status === 400 && e.code === 'PHONE_REQUIRED'
  );
  assert.equal(calls.length, 0);
});

test('sandbox Cashfree failure never falls back to live Razorpay', async () => {
  for (const status of [401, 429, 500]) {
    createStatus = status;
    await assert.rejects(payments.createOrder({ amountPaise: 1000, customer }), /gateway down/);
  }
});

test('Cashfree is the default when PAYMENT_PROVIDER is not set', async () => {
  delete process.env.PAYMENT_PROVIDER;
  assert.equal(payments.activeProviderName(), 'cashfree');
  assert.equal((await payments.createOrder({ amountPaise: 1000, customer })).provider, 'cashfree');
});

test('live site without Cashfree keys yet keeps using live Razorpay', async (t) => {
  const { getRazorpay } = await import('../utils/razorpay.js');
  const saved = { ...process.env };
  const api = Object.getPrototypeOf(getRazorpay().api);
  const realPost = api.post;
  t.after(() => { Object.assign(process.env, saved); api.post = realPost; });
  delete process.env.PAYMENT_PROVIDER;
  delete process.env.CASHFREE_APP_ID;
  process.env.CASHFREE_ENV = 'production';
  api.post = async ({ data }) => ({ id: 'order_1', status: 'created', ...data });
  assert.equal((await payments.createOrder({ amountPaise: 1000, customer })).provider, 'razorpay');
});

test('Razorpay verify is rejected without a signature', async () => {
  const r = await run(verifyFitcoinPayment, { razorpayOrderId: 'order_1', razorpayPaymentId: 'pay_1', amount: 99999 });
  assert.equal(r.status, 400);
  assert.deepEqual(credited, []);
});

test('Fitcoins: credits the amount paid, once, even for simultaneous requests', async () => {
  paidOrder('cf_1', 100, { type: 'buy_fitcoin' });
  const body = { provider: 'cashfree', orderId: 'cf_1', amount: 99999 };
  const results = await Promise.all([1, 2, 3].map(() => run(verifyFitcoinPayment, body)));
  assert.deepEqual(credited, [100]);
  assert.equal(results.filter((r) => r.err?.code === 'PAYMENT_ALREADY_USED').length, 2);
});

test('an order used before the ledger existed is refused', async () => {
  legacyUsed = true;
  paidOrder('cf_old', 100, { type: 'buy_fitcoin' });
  const r = await run(verifyFitcoinPayment, { provider: 'cashfree', orderId: 'cf_old' });
  assert.equal(r.status, 409);
  assert.deepEqual(credited, []);
});

test('an order more than a day old is refused, a fresh one is not', async () => {
  const at = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toISOString();
  paidOrder('cf_25h', 100, { type: 'buy_fitcoin' });
  orders.cf_25h.created_at = at(25);
  paidOrder('cf_1h', 50, { type: 'buy_fitcoin' });
  orders.cf_1h.created_at = at(1);
  const r = await run(verifyFitcoinPayment, { provider: 'cashfree', orderId: 'cf_25h' });
  assert.equal(r.err?.code, 'PAYMENT_TOO_OLD');
  await run(verifyFitcoinPayment, { provider: 'cashfree', orderId: 'cf_1h' });
  assert.deepEqual(credited, [50]);
});

test('unpaid, wrong-amount and other-player orders are refused', async () => {
  const confirm = (orderId, expectedAmount = 100) =>
    confirmPayment({ body: { provider: 'cashfree', orderId }, expectedAmount, playerId: PLAYER, kind: 'k' });
  paidOrder('a', 1, { type: 'k' });
  paidOrder('b', 100, { type: 'k', playerId: 'someone-else' });
  paidOrder('c', 100, { type: 'k' });
  orders.c.order_status = 'ACTIVE';
  await assert.rejects(confirm('a'), /amount does not match/);
  await assert.rejects(confirm('b'), /different booking/);
  await assert.rejects(confirm('c'), /not completed/);
});

test('a client-supplied payment id is ignored for Cashfree', async () => {
  paidOrder('cf_2', 100, { type: 'k' });
  const c = await confirmPayment({
    body: { provider: 'cashfree', orderId: 'cf_2', paymentId: 'victims_payment' }, expectedAmount: 100, playerId: PLAYER, kind: 'k',
  });
  assert.equal(c.paymentId, 'real_cf_2');
});

test('subscription order uses the venue price, not the client price', async () => {
  const r = await post('/order', { groundId: VENUE, planName: 'Annual', price: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.amount, 5000);
  assert.equal(calls[0].body.order_amount, 5000);
  assert.equal((await post('/order', { groundId: VENUE, planName: 'Made up', price: 1 })).status, 400);
  assert.equal((await post('/order', { planName: 'Annual', price: 1 })).status, 400);
});

test('subscription verify uses the plan validity and works once', async () => {
  const tags = { type: 'direct_subscription', planName: 'Standard', category: 'general', groundId: VENUE };
  paidOrder('s_1', 900, tags);
  const body = { provider: 'cashfree', orderId: 's_1', groundId: VENUE, planName: 'Standard', validityDays: 9999, price: 1 };
  const r = await post('/verify', body);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(Math.round((savedSubs[0].expiresAt - savedSubs[0].startDate) / 86400000), 30);
  assert.equal(savedSubs[0].price, 900);
  assert.equal((await post('/verify', body)).status, 409);
  paidOrder('s_2', 1, tags);
  assert.equal((await post('/verify', { ...body, orderId: 's_2' })).status, 409);
  assert.equal(savedSubs.length, 1);
});

test('only admins can create a subscription without paying', async () => {
  const body = { planName: 'Free', price: 0 };
  assert.equal((await post('', body)).status, 403);
  role = 'admin';
  assert.equal((await post('', body)).status, 201);
});

test('Cashfree webhook verifies with the normal secret key', async () => {
  const rawBody = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: 'o' }, payment: { payment_status: 'SUCCESS', payment_amount: 170.0 } } });
  const ts = '1617695238078';
  const signature = crypto.createHmac('sha256', 'cf-secret').update(ts + rawBody).digest('base64');
  const headers = { 'x-webhook-timestamp': ts, 'x-webhook-signature': signature };
  assert.equal((await payments.verifyWebhook('cashfree', { headers, rawBody })).amountPaise, 17000);
  await assert.rejects(payments.verifyWebhook('cashfree', { headers, rawBody: `${rawBody} ` }), /Invalid webhook signature/);
});
