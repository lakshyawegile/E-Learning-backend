const express = require('express');
const authenticate = require('../middlewares/auth');
const requireOrgAdmin = require('../middlewares/requireOrgAdmin');
const {
  getAppOpen,
  dismissPopup,
  listPopups,
  createPopup,
  updatePopup,
  deletePopup,
} = require('../controllers/popupBannerController');

const router = express.Router();

const admin = [authenticate, requireOrgAdmin];

// Admin — declared before /popup/:popupId/... so 'admin' is never read as an id
router.get('/admin/popups', admin, listPopups);
router.post('/admin/popups', admin, createPopup);
router.put('/admin/popups/:popupId', admin, updatePopup);
router.delete('/admin/popups/:popupId', admin, deletePopup);

// App. Optional auth: the popup is nicer with a user (frequency, audience) but
// the app must be able to open without a valid token.
router.get('/', authenticate.optional, getAppOpen);
router.post('/popup/:popupId/dismiss', authenticate, dismissPopup);

module.exports = router;
