const express = require('express');
const requireOrgAdmin = require('../middlewares/requireOrgAdmin');
const {
  getPaymentConfig,
  createPaymentOrder,
  verifyPayment,
  getPaymentStatus,
  reportPaymentFailure,
  getEntitlements,
  listTransactions,
  getTransactionSummary,
} = require('../controllers/paymentController');

const router = express.Router();

// Public: the app asks on start whether in-app payment is available at all.
// Returns only the public key id — never a secret.
router.get('/config', getPaymentConfig);

// Everything below needs a logged-in user (mounted behind `authenticate`).
router.post('/order', createPaymentOrder);
router.post('/verify', verifyPayment);
router.post('/failed', reportPaymentFailure);
router.get('/status/:orderId', getPaymentStatus);
router.get('/entitlements', getEntitlements);

// Admin: every transaction, for the dashboard's Transactions page.
// No clash with '/status/:orderId' above — that route only matches paths whose
// first segment is 'status', so '/admin/...' can never be read as an orderId.
router.get('/admin/transactions', requireOrgAdmin, listTransactions);
router.get('/admin/summary', requireOrgAdmin, getTransactionSummary);

module.exports = router;
