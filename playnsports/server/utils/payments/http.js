import crypto from 'crypto';

// Small fetch wrapper shared by every payment provider.
//
// We deliberately avoid adding a Cashfree/Zoho SDK dependency: Node 18+
// ships a global fetch, and both APIs are plain JSON over HTTPS. Keeping the
// transport here means every provider fails in the same shape, so the
// gateway facade can decide whether a failure is worth falling back from.

export const gatewayError = (message, status = 502, extra = {}) => {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
};

/**
 * Perform a JSON request and return the parsed body.
 *
 * Errors are tagged with:
 *   - `providerStatus` — the raw HTTP status from the gateway
 *   - `retryable`      — whether trying another provider could plausibly work
 *
 * A 400 from Cashfree is a bad request (bad phone, bad order id) and should
 * surface to the user. A 401/403/429/5xx or a timeout is an availability
 * problem, so the facade may fall back to another configured provider.
 */
export const requestJson = async (
  url,
  { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}
) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }

    if (!res.ok) {
      const reason =
        data?.message ||
        data?.error?.description ||
        data?.error?.message ||
        data?.error_description ||
        `Payment gateway request failed (${res.status})`;
      throw gatewayError(reason, 502, {
        providerStatus: res.status,
        providerBody: data,
        retryable: res.status >= 500 || [401, 403, 429].includes(res.status),
      });
    }

    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw gatewayError('Payment gateway timed out', 504, { retryable: true });
    }
    if (err.status) throw err;
    // Network/DNS/TLS failure — another provider may still be reachable.
    throw gatewayError(err.message || 'Could not reach the payment gateway', 502, {
      retryable: true,
      cause: err,
    });
  } finally {
    clearTimeout(timer);
  }
};

/** Timing-safe string comparison that tolerates different lengths. */
export const safeEqual = (a = '', b = '') => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
};
