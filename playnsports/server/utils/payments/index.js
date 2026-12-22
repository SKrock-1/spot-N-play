import * as razorpay from './razorpay.js';
import * as cashfree from './cashfree.js';
import * as zoho from './zoho.js';
import { gatewayError } from './http.js';

// One provider-neutral payment gateway.
//
// Controllers always call `payments.createOrder` / `payments.fetchOrder` /
// `payments.refund` and never import a provider directly. Which provider is
// live is a deployment decision (`PAYMENT_PROVIDER`), not a code change.
//
// Cashfree is the default. Razorpay is the fallback, so a live deployment
// without Cashfree keys yet keeps taking payments through Razorpay.

const PROVIDERS = { razorpay, cashfree, zoho };

export const activeProviderName = () =>
  String(process.env.PAYMENT_PROVIDER || 'cashfree').toLowerCase();

export const providerNames = () => Object.keys(PROVIDERS);

export const providerStatus = () =>
  Object.entries(PROVIDERS).map(([name, provider]) => ({
    name,
    configured: provider.isConfigured(),
    active: name === activeProviderName(),
  }));

const moduleFor = (name) => {
  const key = String(name || activeProviderName()).toLowerCase();
  const provider = PROVIDERS[key];
  if (!provider) {
    throw gatewayError(`Unknown payment provider "${key}"`, 400, {
      code: 'UNKNOWN_PROVIDER',
    });
  }
  return { key, provider };
};

const configuredModuleFor = (name) => {
  const resolved = moduleFor(name);
  if (!resolved.provider.isConfigured()) {
    throw gatewayError(`${resolved.key} is not configured`, 503, {
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
    });
  }
  return resolved;
};

const fallbackNames = () =>
  String(process.env.PAYMENT_FALLBACK_PROVIDERS ?? 'razorpay')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);

/**
 * Create an order with the active provider, falling back to another
 * configured provider only when the failure is an availability problem
 * (missing credentials, 401/403/429/5xx, timeout). A validation error from
 * the active provider is surfaced as-is — silently switching gateways there
 * would hide a real configuration bug.
 *
 * A test-mode gateway never falls back to a live one (or the reverse), so a
 * sandbox outage can't charge real money.
 */
export const createOrder = async (options = {}) => {
  const requested = String(options.provider || activeProviderName()).toLowerCase();
  const chain = [...new Set([requested, ...fallbackNames()])];
  const requestedIsLive = PROVIDERS[requested]?.isLive();
  let lastError = null;

  for (const name of chain) {
    const provider = PROVIDERS[name];
    if (!provider || !provider.isConfigured()) continue;
    if (provider.isLive() !== requestedIsLive) continue;

    try {
      const order = await provider.createOrder(options);
      return order;
    } catch (err) {
      lastError = err;
      const canFallback =
        err?.retryable ||
        err?.code === 'PROVIDER_UNAVAILABLE' ||
        err?.providerStatus >= 500 ||
        err?.providerStatus === 401 ||
        err?.providerStatus === 403 ||
        err?.providerStatus === 429;
      if (!canFallback) throw err;
      console.warn(
        `[payments] ${name} order creation failed, trying fallback:`,
        err.message
      );
    }
  }

  if (lastError) throw lastError;
  throw gatewayError('No payment provider is configured', 503, {
    code: 'PROVIDER_UNAVAILABLE',
  });
};

export const fetchOrder = async (orderId, { provider, ...rest } = {}) =>
  configuredModuleFor(provider).provider.fetchOrder(orderId, rest);

export const refund = async (options = {}) =>
  configuredModuleFor(options.provider).provider.refund(options);

export const verifyPaymentSignature = (options = {}) => {
  const { provider, key } = moduleFor(options.provider);
  if (key === 'razorpay' && !process.env.RAZORPAY_KEY_SECRET) {
    throw gatewayError('Razorpay is not configured', 503, {
      code: 'PROVIDER_UNAVAILABLE',
    });
  }
  return provider.verifyPaymentSignature(options);
};

export const verifyWebhook = async (provider, request) =>
  configuredModuleFor(provider).provider.verifyWebhook(request);

export const checkoutConfig = (provider) => {
  const resolved = configuredModuleFor(provider);
  return { ...resolved.provider.checkoutConfig(), provider: resolved.key };
};

/**
 * The provider-neutral fields every order-creation response must include.
 * Existing fields (`orderId`, `amount`, `currency`, `keyId`) are preserved so
 * older clients keep working while the new checkout helper rolls out.
 */
export const orderResponse = (order) => ({
  orderId: order.id,
  provider: order.provider,
  paymentSessionId: order.paymentSessionId || null,
  checkout: order.checkout || { provider: order.provider },
  keyId:
    order.checkout?.keyId ||
    (order.provider === 'razorpay' ? process.env.RAZORPAY_KEY_ID : undefined),
  currency: order.currency || 'INR',
});

/**
 * Namespace form of the same API, so callers can `payments.fetchOrder(...)`
 * without importing each function by name.
 */
export const payments = {
  createOrder,
  fetchOrder,
  refund,
  verifyPaymentSignature,
  verifyWebhook,
  checkoutConfig,
  orderResponse,
  activeProviderName,
  providerNames,
  providerStatus,
};
