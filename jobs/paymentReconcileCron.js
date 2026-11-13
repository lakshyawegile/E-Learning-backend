/**
 * Catches payments the app never reported.
 *
 * If the phone dies, loses network or is killed between a successful payment
 * and the /verify call, the money is taken but our row is still CREATED. This
 * sweep asks Razorpay what really happened and grants access if it was paid.
 *
 * It is what makes the inbound webhook optional: every call here is OUTBOUND to
 * api.razorpay.com, so no public URL or TLS cert is needed on our side.
 */
const cron = require('node-cron');
const { Payment } = require('../models');
const rzp = require('../config/razorpay');
const { settleFromRazorpay } = require('../controllers/paymentController');
const logger = require('../utils/logger');

const CRON_SCHEDULE = process.env.PAYMENT_RECONCILE_CRON_SCHEDULE || '*/2 * * * *';

// Give the app a moment to call /verify itself before we go asking.
const MIN_AGE_MINUTES = Number(process.env.PAYMENT_RECONCILE_MIN_AGE_MIN) || 2;
// Razorpay orders do not get paid days later; past this we stop asking.
const MAX_AGE_HOURS = Number(process.env.PAYMENT_RECONCILE_MAX_AGE_HOURS) || 24;
const BATCH = 25;

let running = false;
let scheduledJob = null;

async function reconcilePendingPayments() {
  if (!rzp.isConfigured()) return { processed: 0, skipped: 'NOT_CONFIGURED' };

  const now = Date.now();
  const due = await Payment.find({
    status: 'CREATED',
    razorpayOrderId: { $ne: '' },
    createdAt: {
      $lte: new Date(now - MIN_AGE_MINUTES * 60 * 1000),
      $gte: new Date(now - MAX_AGE_HOURS * 60 * 60 * 1000),
    },
    // Only this mode's rows — test orders do not exist under live keys
    mode: rzp.mode,
  })
    .sort({ createdAt: 1 })
    .limit(BATCH);

  if (!due.length) return { processed: 0 };

  let recovered = 0;
  for (const payment of due) {
    try {
      const result = await settleFromRazorpay(payment, 'reconcile');
      if (result.ok && result.status === 'PAID') recovered += 1;
    } catch (err) {
      logger.error(`[paymentReconcile] ${payment.razorpayOrderId}: ${err.message || err}`);
    }
  }

  if (recovered) {
    console.log(`[paymentReconcile] recovered ${recovered} payment(s) the app never reported`);
  }
  return { processed: due.length, recovered };
}

function startPaymentReconcileCron() {
  if (scheduledJob) return scheduledJob;

  if (!rzp.enabled) {
    logger.info('[paymentReconcile] Disabled (RAZORPAY_ENABLED=false)');
    return null;
  }
  if (!cron.validate(CRON_SCHEDULE)) {
    logger.error('[paymentReconcile] Invalid schedule:', CRON_SCHEDULE);
    return null;
  }

  scheduledJob = cron.schedule(CRON_SCHEDULE, async () => {
    if (running) return;
    running = true;
    try {
      await reconcilePendingPayments();
    } catch (err) {
      logger.error('[paymentReconcile] error:', err.message || err);
    } finally {
      running = false;
    }
  });

  console.log(`[paymentReconcile] payment reconciliation "${CRON_SCHEDULE}" mode=${rzp.mode}`);
  return scheduledJob;
}

module.exports = { startPaymentReconcileCron, reconcilePendingPayments };
