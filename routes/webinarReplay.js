const express = require('express');
const authenticate = require('../middlewares/auth');
const requireOrgAdmin = require('../middlewares/requireOrgAdmin');
const {
  getCurrentReplay,
  postViewerComment,
  listReplays,
  createReplay,
  updateReplay,
  deleteReplay,
  listComments,
  importSessionComments,
  updateComment,
  deleteComment,
} = require('../controllers/webinarReplayController');

const router = express.Router();

// Auth is per route: the app read is public, posting needs a user, and admin
// routes use strict `authenticate` so an expired admin token gets the
// TOKEN_EXPIRED 401 the dashboard's refresh flow relies on.
const admin = [authenticate, requireOrgAdmin];

// Admin — declared first so /admin/... is never read as a replay id
router.get('/admin', admin, listReplays);
router.post('/admin', admin, createReplay);
router.put('/admin/comments/:commentId', admin, updateComment);
router.delete('/admin/comments/:commentId', admin, deleteComment);
router.put('/admin/:id', admin, updateReplay);
router.delete('/admin/:id', admin, deleteReplay);
router.get('/admin/:id/comments', admin, listComments);
router.post('/admin/:id/comments', admin, importSessionComments);

// App
router.get('/current', authenticate.optional, getCurrentReplay);
router.post('/:id/comments', authenticate, postViewerComment);

module.exports = router;
