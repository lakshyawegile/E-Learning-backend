const express = require('express');
const teacherRoutes = require('./teachers');
const courseRoutes = require('./courses');
const freeVideoRoutes = require('./freeVideos');
const ctoBannerRoutes = require('./ctoBanners');
const quizRoutes = require('./quizzes');
const authRoutes = require('./auth');
const salesRoutes = require('./sales');
const subscriptionRoutes = require('./subscriptions');
const dashboardRoutes = require('./dashboard');
const progressRoutes = require('./progress');
const { publicAnalyticsRoutes, protectedAnalyticsRoutes } = require('./analytics');
const newsRoutes = require('./news');
const userRoutes = require('./user');
const notificationRoutes = require('./notifications');
const appModuleRoutes = require('./appModules');
const shortVideoRoutes = require('./shortVideos');
const sheetSyncRoutes = require('./sheetSync');
const founderRoutes = require('./founder');
const journeyRoutes = require('./journey');
const chatRoutes = require('./chat');
const testimonialRoutes = require('./testimonials');
const configRoutes = require('./config');
const seminarRoutes = require('./seminars');
const assistantRoutes = require('./assistant');
const webinarScheduleRoutes = require('./webinarSchedules');
const premiumFeaturesRoutes = require('./premiumFeatures');
const paymentRoutes = require('./payments');
const appContentRoutes = require('./appContent');
const webinarReplayRoutes = require('./webinarReplay');
const { getContentManifest } = require('../controllers/appContentController');
const oneOnOneRoutes = require('./oneOnOne');
const profileQuestionRoutes = require('./profileQuestions');
const couponRoutes = require('./coupons');
const appOpenRoutes = require('./appOpen');
const { getHome } = require('../controllers/homeController');
const { logInstall } = require('../controllers/analyticsController');
const { getSocialLinks, getContactNumber } = require('../controllers/socialLinksController');
const { uploadSingleImage, uploadImage, uploadSingleVideo, uploadVideo, serveMediaImage } = require('../controllers/mediaController');
const authenticate = require('../middlewares/auth');

const router = express.Router();

// GET /api/health
router.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Public routes (no auth required)
router.use('/auth', authRoutes);
router.post('/analytics/log-install', logInstall);
router.use(publicAnalyticsRoutes);
router.use('/app-modules', appModuleRoutes);
router.use('/sheet-sync', sheetSyncRoutes);
// Public: works with or without a token (uses req.user's org if logged in, else the default org)
router.get('/config/social-links', authenticate.optional, getSocialLinks);
// Public safety net: always 200 with a usable number, so the app never needs its own fallback
router.get('/config/contact', authenticate.optional, getContactNumber);
// Public: the app polls this on every open; answers 304 when nothing changed
router.get('/app-content/manifest', authenticate.optional, getContentManifest);
// Public: streams the raw image bytes straight from S3, no JSON envelope
router.get('/media/:folder/:filename', serveMediaImage);

// TEMP: skip JWT for test push endpoints under /notifications
function authenticateUnlessTestNotification(req, res, next) {
  if (
    req.method === 'POST' &&
    (req.path === '/test-news' || req.path === '/test-webinar')
  ) {
    return next();
  }
  return authenticate(req, res, next);
}

// Protected routes (require JWT token)
router.use('/teachers', authenticate, teacherRoutes);
router.use('/courses', authenticate, courseRoutes);
router.use('/free-videos', authenticate, freeVideoRoutes);
router.use('/cto-banners', authenticate, ctoBannerRoutes);
router.use('/quizzes', authenticate, quizRoutes);
router.use('/sales', authenticate, salesRoutes);
router.use('/subscriptions', authenticate, subscriptionRoutes);
router.use('/dashboard', authenticate, dashboardRoutes);
// Everything the Home screen needs, in one call
router.get('/home', authenticate, getHome);
router.use('/progress', authenticate, progressRoutes);
router.use('/analytics', authenticate, protectedAnalyticsRoutes);
router.use('/news', authenticate, newsRoutes);
router.use('/user', authenticate, userRoutes);
router.use('/notifications', authenticateUnlessTestNotification, notificationRoutes);
router.use('/short-videos', authenticate, shortVideoRoutes);
router.use('/founder', authenticate, founderRoutes);
router.use('/journey', authenticate, journeyRoutes);
router.use('/chat', authenticate, chatRoutes);
router.use('/testimonials', authenticate, testimonialRoutes);
router.use('/config', authenticate, configRoutes);
router.use('/seminars', authenticate, seminarRoutes);
router.use('/webinar-schedules', authenticate, webinarScheduleRoutes);
router.use('/assistant', authenticate, assistantRoutes);
// GET /config is public (marketing content); the PUT inside is still gated by requireOrgAdmin,
// which 403s when no token populated req.user. Optional auth keeps admin writes working.
// GET /payments/config is public so the app can ask whether payments are on
// even with a stale token; every other handler enforces its own 401.
router.use('/payments', authenticate.optional, paymentRoutes);
router.use('/app-content', authenticate, appContentRoutes);
// Auth is applied per route inside: GET /current is public, posting needs a user, /admin needs an org admin
router.use('/webinar-replay', webinarReplayRoutes);
router.use('/premium-features', authenticate.optional, premiumFeaturesRoutes);
router.use('/one-on-one', authenticate.optional, oneOnOneRoutes);
router.use('/profile-questions', authenticate, profileQuestionRoutes);
// Coupons: app routes need a logged-in user (the phone comes from the DB, never the body);
// every admin route inside is additionally gated by requireOrgAdmin.
router.use('/coupons', authenticate, couponRoutes);
// Auth is per route inside: the app read is optional-auth, admin is strict.
router.use('/app-open', appOpenRoutes);
router.post('/media/upload', authenticate, uploadSingleImage, uploadImage);
// Video upload: disk-backed and streamed to S3, so a 20 MB file never sits in memory
router.post('/media/upload-video', authenticate, uploadSingleVideo, uploadVideo);

module.exports = router;
