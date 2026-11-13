const express = require('express');
const requireOrgAdmin = require('../middlewares/requireOrgAdmin');
const {
  listMediaItems,
  createMediaItem,
  updateMediaItem,
  deleteMediaItem,
  reorderMediaItems,
} = require('../controllers/appContentController');

const router = express.Router();

// Admin only. The public manifest is mounted separately in routes/index.js so
// the app can read it without a token.
router.get('/items', requireOrgAdmin, listMediaItems);
router.post('/items', requireOrgAdmin, createMediaItem);
router.put('/items/reorder', requireOrgAdmin, reorderMediaItems);
router.put('/items/:id', requireOrgAdmin, updateMediaItem);
router.delete('/items/:id', requireOrgAdmin, deleteMediaItem);

module.exports = router;
