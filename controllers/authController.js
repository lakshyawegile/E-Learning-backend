const { User } = require('../models');
const jwt = require('jsonwebtoken');
const AppOtp = require('../models/AppOtp');
const logger = require('../utils/logger');
const { queueLead } = require('../services/crmLeadSync');
const crypto = require('crypto');
const https = require('https');
const { LIMITS, OTP_TTL_MS, hashOtp, requestOrigin, record, checkSendAllowed } = require('../services/otpSecurity');

const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';
const JWT_EXPIRY = process.env.JWT_EXPIRY || '30d';

/**
 * Four random digits.
 *
 * The old version used Math.floor(Math.random() * 9), which yields 0-8: the
 * digit 9 never appeared in any OTP this service ever sent, cutting the space
 * from 10,000 to 6,561. It also assigned to an undeclared `i`, making the loop
 * counter a global that two concurrent requests could tread on.
 *
 * crypto.randomInt is used over Math.random because this is a credential.
 */
function generateOtp() {
  let otp = '';
  for (let i = 0; i < 4; i++) otp += crypto.randomInt(0, 10);
  return otp;
}

// Was hardcoded in this file, and so is in git history: treat the old key as
// burned and rotate it in the MSG91 console. The literal stays as a fallback
// only so that deploying this change cannot take login down on its own.
const MSG91_AUTH_KEY = process.env.MSG91_AUTH_KEY || '418362AQv48ESE9660a4865P1';
const MSG91_TEMPLATE_ID = process.env.MSG91_TEMPLATE_ID || '660a480cd6fc056a6f10fb42';
if (!process.env.MSG91_AUTH_KEY) {
  logger.warn('MSG91_AUTH_KEY is not set — falling back to the key committed in source. Set it in .env and rotate the old key.');
}

/**
 * Sends the OTP and resolves with what MSG91 actually said.
 *
 * The previous version fired the request and returned { status: true }
 * immediately, without waiting: the caller's `if (!response.status)` branch
 * could never run, so a total SMS outage looked exactly like success.
 */
const sendOtpPhoneNumber = (mobile, otp) =>
  new Promise((resolve) => {
    const path =
      `/api/v5/otp?template_id=${encodeURIComponent(MSG91_TEMPLATE_ID)}` +
      `&mobile=${encodeURIComponent(`91${mobile}`)}` +
      `&authkey=${encodeURIComponent(MSG91_AUTH_KEY)}` +
      `&otp=${encodeURIComponent(otp)}&invisible=&otp_length=4`;

    const request = https.request(
      { method: 'POST', hostname: 'control.msg91.com', path, headers: { 'Content-Type': 'application/json' } },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          let parsed = {};
          try {
            parsed = JSON.parse(body);
          } catch {
            // MSG91 occasionally answers with a bare string; not fatal.
          }
          const ok = response.statusCode === 200 && parsed.type !== 'error';
          if (!ok) logger.error('MSG91 rejected an OTP send', { statusCode: response.statusCode, body: body.slice(0, 300) });
          resolve({
            status: ok,
            msg91Status: String(parsed.type || response.statusCode || ''),
            msg91RequestId: String(parsed.request_id || parsed.requestId || ''),
          });
        });
      }
    );

    // Without this the request hangs until the socket times out, holding the
    // user on a spinner.
    request.setTimeout(10000, () => {
      request.destroy();
      logger.error('MSG91 request timed out');
      resolve({ status: false, msg91Status: 'timeout', msg91RequestId: '' });
    });

    request.on('error', (err) => {
      logger.error('MSG91 request failed', { message: err.message });
      resolve({ status: false, msg91Status: 'network_error', msg91RequestId: '' });
    });

    request.end();
  });

// POST /api/auth
const authWithOtp = async (req, res) => {
  try {
    const { mobile, role = 'USER' } = req.body;
    if (!mobile) {
      return res.status(400).json({ message: 'mobile is required' });
    }

    const origin = requestOrigin(req);

    const user = await User.findOne({ mobile, role });
    if (role === 'ORG_ADMIN' && !user) {
      return res.status(404).json({ message: 'ORG_ADMIN user not found for this mobile' });
    }
    const exists = !!user;

    // Checked before anything is sent, so a blocked caller costs an indexed
    // count and nothing else — no SMS, no spend.
    const blocked = await checkSendAllowed(mobile, origin.ip);
    if (blocked) {
      record({
        ...origin,
        phone: mobile,
        role,
        event: 'blocked_rate_limit',
        limitHit: blocked.limit,
        userExisted: exists,
        userId: user ? user._id : null,
      });
      logger.warn('OTP send blocked', { phone: mobile, ip: origin.ip, limit: blocked.limit });
      return res.status(429).json({
        message: blocked.message,
        status: false,
        code: 'RATE_LIMITED',
        retryAfterSeconds: blocked.retryAfterSeconds,
      });
    }

    const otp = generateOtp();
    const response = await sendOtpPhoneNumber(mobile, otp);
    if (!response || !response.status) {
      record({
        ...origin,
        phone: mobile,
        role,
        event: 'send_failed',
        msg91Status: response?.msg91Status || '',
        userExisted: exists,
        userId: user ? user._id : null,
      });
      logger.error('Failed to send OTP via MSG91', response);
      return res.status(500).json({ message: 'Failed to send OTP', status: false });
    }

    // attempts resets to 0: a new code deserves a fresh set of guesses.
    await AppOtp.findOneAndUpdate(
      { phone: mobile, role },
      {
        $set: {
          otp,
          role,
          attempts: 0,
          expiresAt: new Date(Date.now() + OTP_TTL_MS),
          updatedAt: new Date(),
        },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true, returnOriginal: false }
    );

    record({
      ...origin,
      phone: mobile,
      role,
      event: 'sent',
      otpHash: hashOtp(otp),
      msg91Status: response.msg91Status,
      msg91RequestId: response.msg91RequestId,
      userExisted: exists,
      userId: user ? user._id : null,
    });

    return res.json({
      message: 'OTP send SuccessFully !!',
      status: true,
      userExists: exists,
      userId: user ? user._id : null,
    });
  } catch (err) {
    logger.error('authentication error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

// POST /api/auth/verify-otp
const verifyOtp = async (req, res) => {
  try {
    const {
      mobile,
      role,
      userId,
      otp,
      name = '',
      email = '',
      organizationId = '6972184e424ea4761fff6655',
      fcm_token,
      device_id,
    } = req.body;
    if (!mobile || !role) return res.status(400).json({ message: 'mobile or role are required' });
    if (!otp) return res.status(400).json({ message: 'otp is required' });

    const origin = requestOrigin(req);
    const logFailure = (failureReason, attemptNumber = null) =>
      record({ ...origin, phone: mobile, role, event: 'verify_failed', failureReason, attemptNumber, otpHash: hashOtp(otp) });

    const appOtp = await AppOtp.findOne({ phone: mobile, role });
    if (!appOtp) {
      logFailure('no_pending_otp');
      return res.status(400).json({ message: 'Invalid Mobile or role' });
    }

    // Rows written before expiry existed have no expiresAt; treating that as
    // expired forces one fresh send rather than honouring an unbounded code.
    if (!appOtp.expiresAt || appOtp.expiresAt.getTime() <= Date.now()) {
      await AppOtp.deleteOne({ _id: appOtp._id });
      logFailure('expired');
      return res.status(400).json({ message: 'OTP has expired. Please request a new one.', code: 'OTP_EXPIRED' });
    }

    if (appOtp.otp !== otp) {
      const attemptNumber = (appOtp.attempts || 0) + 1;
      if (attemptNumber >= LIMITS.VERIFY_ATTEMPTS) {
        // Throwing the code away is the point: without this a 4-digit OTP is
        // guessable by anyone willing to keep trying.
        await AppOtp.deleteOne({ _id: appOtp._id });
        logFailure('too_many_attempts', attemptNumber);
        logger.warn('OTP discarded after too many wrong guesses', { phone: mobile, ip: origin.ip });
        return res.status(429).json({
          message: 'Too many incorrect attempts. Please request a new OTP.',
          code: 'TOO_MANY_ATTEMPTS',
        });
      }
      await AppOtp.updateOne({ _id: appOtp._id }, { $inc: { attempts: 1 }, $set: { updatedAt: new Date() } });
      logFailure('wrong_otp', attemptNumber);
      return res.status(400).json({
        message: 'Invalid OTP',
        attemptsRemaining: LIMITS.VERIFY_ATTEMPTS - attemptNumber,
      });
    }

    await AppOtp.deleteOne({ _id: appOtp._id });
    record({ ...origin, phone: mobile, role, event: 'verify_ok', otpHash: hashOtp(otp), attemptNumber: (appOtp.attempts || 0) + 1 });

    const query = userId ? { _id: userId } : { mobile, role };
    let user = await User.findOne(query);

    if (!user) {
      // Create user after successful OTP verification; include email only when provided
      const payload = { name, role, mobile, organizationId };
      if (typeof email === 'string' && email.trim()) {
        payload.email = email.trim();
      }
      if (fcm_token && typeof fcm_token === 'string' && fcm_token.trim()) {
        payload.fcmToken = fcm_token.trim();
      }
      if (device_id && typeof device_id === 'string' && device_id.trim()) {
        payload.device_id = device_id.trim();
      }
      user = await User.create(payload);

      // New signup -> push the lead to the CRM. Deliberately not awaited: a CRM
      // outage must never slow down or fail the signup itself. Failures land in
      // the CrmLeadSync outbox and are retried by crmLeadRetryCron.
      queueLead(user, 'signup');
    } else {
      let shouldSave = false;

      // Device binding check (skip for special mobile)
      if (mobile !== '8950443792' && device_id && typeof device_id === 'string' && device_id.trim()) {
        const cleanedDeviceId = device_id.trim();
        if (user.device_id && user.device_id !== cleanedDeviceId) {
          return res.status(400).json({ message: 'Login not allowed from a different device' });
        }
        if (!user.device_id) {
          user.device_id = cleanedDeviceId;
          shouldSave = true;
        }
      }

      if (fcm_token && typeof fcm_token === 'string' && fcm_token.trim()) {
        const cleanedToken = fcm_token.trim();
        if (user.fcmToken !== cleanedToken) {
          user.fcmToken = cleanedToken;
          shouldSave = true;
        }
      }

      if (shouldSave) {
        await user.save();
      }
    }

    // Generate JWT token (expiry from env: JWT_EXPIRY, e.g. 15m, 1h, 7d)
    const token = jwt.sign(
      { userId: user._id, role: user.role, organizationId: user.organizationId },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRY }
    );

    return res.json({ message: 'OTP verified', user, token });
  } catch (err) {
    logger.error('verifyOtp error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

// POST /api/auth/refresh
const refreshToken = async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const tokenFromHeader = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
    const token = tokenFromHeader || req.body?.token;

    if (!token) {
      return res.status(401).json({ success: false, code: 'NO_TOKEN', message: 'No token provided or invalid format' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET, { ignoreExpiration: true });
    } catch (err) {
      return res.status(401).json({ success: false, code: 'INVALID_TOKEN', message: 'Invalid token' });
    }

    const user = await User.findById(decoded.userId).lean();
    if (!user) {
      return res.status(401).json({ success: false, code: 'USER_NOT_FOUND', message: 'User not found' });
    }

    const newToken = jwt.sign(
      { userId: user._id, role: user.role, organizationId: user.organizationId },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRY }
    );

    return res.json({ success: true, token: newToken, user });
  } catch (err) {
    logger.error('refreshToken error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

module.exports = {
  authWithOtp,
  verifyOtp,
  refreshToken,
};

