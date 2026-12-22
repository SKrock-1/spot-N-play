// One checkout entry point for every payment surface.
//
// The server decides which gateway is live (PAYMENT_PROVIDER) and returns a
// provider-neutral order (`orderId`, `provider`, `checkout`, `paymentSessionId`,
// legacy `keyId`). This module loads the right browser SDK and resolves with a
// uniform result the verify endpoints already understand:
//
//   { provider, orderId, paymentId, signature }
//
// Callers then POST that straight to their existing verify route. The server
// always re-fetches the order from the gateway, so a tampered browser result
// cannot unlock a booking.

const SDK_URLS = {
  razorpay: 'https://checkout.razorpay.com/v1/checkout.js',
  cashfree: 'https://sdk.cashfree.com/js/v3/cashfree.js',
  zoho: 'https://static.zohocdn.com/zpay/zpay-js/v1/zpayments.js',
};

const SDK_GLOBALS = {
  razorpay: ['Razorpay'],
  cashfree: ['Cashfree'],
  zoho: ['ZPayments', 'ZohoPayments'],
};

const scriptPromises = {};

const loadSdk = (provider) => {
  const src = SDK_URLS[provider];
  if (!src) return Promise.resolve(false);
  const globals = SDK_GLOBALS[provider] || [];
  if (typeof window !== 'undefined' && globals.some((name) => window[name])) {
    return Promise.resolve(true);
  }
  if (scriptPromises[provider]) return scriptPromises[provider];

  scriptPromises[provider] = new Promise((resolve) => {
    if (typeof document === 'undefined') return resolve(false);
    const existing = document.querySelector(`script[data-gateway="${provider}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve(true));
      existing.addEventListener('error', () => resolve(false));
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.dataset.gateway = provider;
    script.onload = () => resolve(true);
    script.onerror = () => {
      scriptPromises[provider] = null;
      resolve(false);
    };
    document.body.appendChild(script);
  });

  return scriptPromises[provider];
};

/** Thrown when the player closes the checkout without paying. */
export class CheckoutDismissedError extends Error {
  constructor(message = 'Payment cancelled') {
    super(message);
    this.name = 'CheckoutDismissedError';
    this.dismissed = true;
  }
}

export const checkoutProvider = (order = {}) =>
  String(order.provider || order.checkout?.provider || 'razorpay').toLowerCase();

/**
 * Open the gateway checkout for an order returned by any create-order route.
 *
 * @param {object} order  Server order response.
 * @param {object} options
 * @param {number} [options.amount]       Rupee amount (Razorpay needs it).
 * @param {string} [options.name]         Merchant name shown in the sheet.
 * @param {string} [options.description]  Line item description.
 * @param {object} [options.user]         { name, email, phone } prefill.
 * @param {string} [options.themeColor]   Brand colour.
 * @returns {Promise<{provider: string, orderId: string, paymentId: string|null, signature: string|null, raw: object}>}
 */
export const openCheckout = async (order, options = {}) => {
  const provider = checkoutProvider(order);
  const loaded = await loadSdk(provider);
  if (!loaded) {
    throw new Error(`${provider} checkout failed to load. Check your internet connection.`);
  }

  if (provider === 'razorpay') return openRazorpay(order, options);
  if (provider === 'cashfree') return openCashfree(order, options);
  if (provider === 'zoho') return openZoho(order, options);

  throw new Error(`Unsupported payment provider: ${provider}`);
};

const openRazorpay = (order, options) =>
  new Promise((resolve, reject) => {
    const Razorpay = window.Razorpay;
    if (!Razorpay) return reject(new Error('Razorpay checkout failed to load'));

    const amountPaise = Math.round(
      Number(options.amount ?? order.amount ?? order.orderAmount ?? 0) * 100
    );
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const rzp = new Razorpay({
      key: order.keyId || order.checkout?.keyId,
      amount: amountPaise,
      currency: order.currency || order.checkout?.currency || 'INR',
      name: options.name || 'PLAYNSPORTS',
      description: options.description || '',
      order_id: order.orderId,
      prefill: {
        name: options.user?.name || '',
        email: options.user?.email || '',
        contact: options.user?.phone || '',
      },
      theme: { color: options.themeColor || '#4ade80' },
      handler: (response) =>
        settle(resolve, {
          provider: 'razorpay',
          orderId: order.orderId,
          paymentId: response?.razorpay_payment_id || null,
          signature: response?.razorpay_signature || null,
          raw: response || {},
        }),
      modal: {
        ondismiss: () => settle(reject, new CheckoutDismissedError()),
      },
    });

    rzp.on?.('payment.failed', (response) => {
      const message =
        response?.error?.description ||
        response?.error?.reason ||
        'Payment failed. Please try again.';
      settle(reject, new Error(message));
    });

    rzp.open();
  });

const openCashfree = async (order, options) => {
  const Cashfree = window.Cashfree;
  if (!Cashfree) throw new Error('Cashfree checkout failed to load');

  const sessionId = order.paymentSessionId || order.checkout?.paymentSessionId;
  if (!sessionId) throw new Error('Cashfree payment session is missing');

  // Cashfree reads the environment from the SDK instance, not the session.
  const cashfree = Cashfree({ mode: order.checkout?.mode || options.mode || 'sandbox' });
  const result = await cashfree.checkout({
    paymentSessionId: sessionId,
    redirectTarget: options.redirectTarget || '_modal',
  });

  if (result?.error) {
    const message =
      result.error.message || result.error.reason || 'Payment failed. Please try again.';
    throw new Error(message);
  }

  // Cashfree does not sign the browser callback. The server fetches the order
  // back and resolves the payment id from Cashfree directly.
  return {
    provider: 'cashfree',
    orderId: order.orderId,
    paymentId: result?.paymentDetails?.paymentId || result?.paymentDetails?.cf_payment_id || null,
    signature: null,
    raw: result || {},
  };
};

const openZoho = (order, options) => {
  const ZPayments = window.ZPayments || window.ZohoPayments;
  if (!ZPayments) throw new Error('Zoho checkout failed to load');

  const sessionId =
    order.paymentSessionId || order.checkout?.sessionId || order.checkout?.paymentSessionId;
  if (!sessionId) throw new Error('Zoho payment session is missing');

  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const widget = new ZPayments({
      account_id: order.checkout?.accountId,
      edition: order.checkout?.edition || 'IN',
      otherOptions: {
        api_key: order.checkout?.apiKey,
        widgetType: options.widgetType || 'popup',
      },
    });

    const onSuccess = (payload) =>
      settle(resolve, {
        provider: 'zoho',
        orderId: order.orderId,
        paymentId: payload?.payment_id || payload?.paymentId || null,
        signature: null,
        raw: payload || {},
      });
    const onFailure = (payload) =>
      settle(
        reject,
        new Error(
          payload?.message || payload?.error?.message || 'Payment failed. Please try again.'
        )
      );
    const onClose = () => settle(reject, new CheckoutDismissedError());

    // Zoho's widget docs have used both the session id key and the callback
    // names across versions; send them all so either contract works.
    const request = widget.requestPaymentMethod({
      payments_session_id: sessionId,
      payment_session_id: sessionId,
      session_id: sessionId,
      success: onSuccess,
      onSuccess,
      failure: onFailure,
      onFailure,
      close: onClose,
      onClose,
    });

    if (request && typeof request.then === 'function') {
      request.then(onSuccess).catch(onFailure);
    }
  });
};
