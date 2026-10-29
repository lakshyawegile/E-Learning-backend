/**
 * Single resolver for the WhatsApp / contact number the app should dial.
 *
 * The number lives in three independent admin screens, and the app also ships
 * its own hardcoded fallback. When this endpoint returned blank (or 401'd), the
 * app quietly used that baked-in number and users landed on the wrong WhatsApp.
 * So the rule here is: never hand back an empty number if we can avoid it, and
 * always say out loud which source it came from.
 *
 * Order of preference:
 *   1. the feature's own CTA number (premium / one-on-one)
 *   2. SocialLinksConfig.whatsapp_number  (the org-wide support number)
 *   3. CONTACT_WHATSAPP_FALLBACK          (env, last resort)
 */
const { SocialLinksConfig, Organization } = require('../models');

const ENV_FALLBACK = String(process.env.CONTACT_WHATSAPP_FALLBACK || '').trim();

// Deliberately NOT routed through utils/logger: LOG_LEVEL is `error` in
// production, and this line has to be visible without turning on every other
// log in the app. Set CONTACT_LOG=false to silence it.
const CONTACT_LOG = String(process.env.CONTACT_LOG || 'true').toLowerCase() !== 'false';

const clean = (value) => String(value || '').replace(/[^\d]/g, '');

/**
 * Resolves the org for a request. Falls back to the default org rather than
 * erroring, because a user with organizationId: null used to get a 400 here —
 * which the app treated as "API down" and answered with its own number.
 */
const resolveOrganizationId = async (req) => {
  const fromToken = req?.user?.organizationId;
  if (fromToken) return String(fromToken);

  const fromEnv = process.env.SOCIAL_LINKS_ORGANIZATION_ID || '';
  if (fromEnv) return fromEnv;

  const org = await Organization.findOne({ status: 'ACTIVE' }).select('_id').lean();
  return org ? String(org._id) : '';
};

/**
 * @param {string} preferred  the feature's own CTA number (may be blank)
 * @param {string} organizationId
 * @returns {{ number: string, source: 'feature'|'social_links'|'env'|'none' }}
 */
const resolveWhatsappNumber = async (preferred, organizationId) => {
  if (clean(preferred)) return { number: clean(preferred), source: 'feature' };

  if (organizationId) {
    const links = await SocialLinksConfig.findOne({ organizationId, isActive: true })
      .select('whatsapp_number')
      .lean();
    if (clean(links?.whatsapp_number)) {
      return { number: clean(links.whatsapp_number), source: 'social_links' };
    }
  }

  if (clean(ENV_FALLBACK)) return { number: clean(ENV_FALLBACK), source: 'env' };

  return { number: '', source: 'none' };
};

/**
 * One line per resolution so you can grep the PM2 log and see exactly what the
 * app was handed. `source=none` is the case that sends users to the app's own
 * fallback number, so it is logged loudly.
 */
const logContactResolution = (where, req, { number, source }) => {
  if (!CONTACT_LOG) return;
  const line =
    `[contact] where=${where} user=${req?.user?.userId || 'anon'} ` +
    `org=${req?.user?.organizationId || 'default'} source=${source} number=${number || '(EMPTY)'}`;
  if (source === 'none') console.error(`${line}  <-- APP WILL USE ITS OWN FALLBACK`);
  else console.log(line);
};

module.exports = { resolveWhatsappNumber, resolveOrganizationId, logContactResolution, clean };
