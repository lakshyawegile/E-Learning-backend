/**
 * Thin Razorpay REST client.
 *
 * Deliberately not the `razorpay` npm package: Node 22 has fetch built in and
 * signature checking is one crypto call, so this adds no dependency and no
 * `npm install` step on the server. Same approach as services/crmLeadSync.js.
 *
 * Every call here is OUTBOUND to api.razorpay.com over HTTPS, which is why the
 * app works without a public inbound URL or a TLS cert on our side.
 */
const crypto = require('crypto');
const rzp = require('../config/razorpay');
const logger = require('../utils/logger');

const API_BASE = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = Number(process.env.RAZORPAY_TIMEOUT_MS) || 15000;

const authHeader = () =>
  `Basic ${Buffer.from(`${rzp.keyId}:${rzp.keySecret}`).toString('base64')}`;

/**
 * Returns { ok, status, body } rather than throwing, so callers can decide
 * whether a failure is retryable. Never logs the secret or the auth header.
 */
async function call(method, path, payload) {
  let res;
  let text = '';
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    return { ok: false, status: 0, body: {}, error: String(err.message || err) };
  }

  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text.slice(0, 300) };
  }

  if (!res.ok) {
    logger.error(`[razorpay] ${method} ${path} -> ${res.status} ${body?.error?.description || ''}`);
  }
  return { ok: res.ok, status: res.status, body, error: body?.error?.description || '' };
}

/**
 * Creates an order. `amount` must already be in paise.
 * payment_capture: 1 auto-captures, otherwise the money sits "authorized" and
 * is released back to the customer after a few days.
 */
async function createOrder({ amount, currency, receipt, notes }) {
  return call('POST', '/orders', {
    amount,
    currency: currency || rzp.currency,
    receipt,
    payment_capture: 1,
    notes: notes || {},
  });
}

/** Every payment attempted against an order, including failed ones. */
async function fetchOrderPayments(orderId) {
  return call('GET', `/orders/${encodeURIComponent(orderId)}/payments`);
}

async function fetchPayment(paymentId) {
  return call('GET', `/payments/${encodeURIComponent(paymentId)}`);
}

/**
 * The checkout signature: HMAC-SHA256 of "<order_id>|<payment_id>" keyed with
 * the API secret. timingSafeEqual so we don't leak anything through timing.
 */
function verifyPaymentSignature({ orderId, paymentId, signature }) {
  if (!orderId || !paymentId || !signature || !rzp.keySecret) return false;
  const expected = crypto
    .createHmac('sha256', rzp.keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Webhook bodies are signed with the webhook secret over the RAW body. */
function verifyWebhookSignature(rawBody, signature) {
  if (!rawBody || !signature || !rzp.webhookSecret) return false;
  const expected = crypto
    .createHmac('sha256', rzp.webhookSecret)
    .update(rawBody)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  createOrder,
  fetchOrderPayments,
  fetchPayment,
  verifyPaymentSignature,
  verifyWebhookSignature,
};
