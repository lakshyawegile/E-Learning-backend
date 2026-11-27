const express = require('express');
const requireOrgAdmin = require('../middlewares/requireOrgAdmin');
const {
  getAvailableOffers, previewCoupon, applyCoupon,
  listCoupons, getCoupon, createCoupon, updateCoupon, deleteCoupon,
  addMember, removeMember, searchUsers,
} = require('../controllers/couponController');

const router = express.Router();

// ---- app: any logged-in user ----
// Declared before '/:couponId' so these literals are not swallowed by it.
router.get('/available', getAvailableOffers);
router.post('/preview', previewCoupon);
router.post('/redeem', applyCoupon);

// ---- admin ----
router.get('/admin/user-search', requireOrgAdmin, searchUsers);

router.get('/', requireOrgAdmin, listCoupons);
router.post('/', requireOrgAdmin, createCoupon);
router.get('/:couponId', requireOrgAdmin, getCoupon);
router.put('/:couponId', requireOrgAdmin, updateCoupon);
router.delete('/:couponId', requireOrgAdmin, deleteCoupon);

router.post('/:couponId/members', requireOrgAdmin, addMember);
router.delete('/:couponId/members/:mobile', requireOrgAdmin, removeMember);

module.exports = router;
