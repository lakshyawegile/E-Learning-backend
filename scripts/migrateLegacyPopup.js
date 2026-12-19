#!/usr/bin/env node
/**
 * One-time migration: DashboardConfig.addons.popup  ->  PopupBanner document.
 *
 * Before Popup Banners existed, each organization's app-open popup lived as
 * four loose fields inside the DashboardConfig.addons blob. This copies that
 * into a real PopupBanner row so it can be edited, scheduled, targeted,
 * switched off and counted like any other banner.
 *
 * Safe to run more than once: an organization that already has any PopupBanner
 * is skipped, so a second run cannot create duplicates.
 *
 * It never deletes or edits addons.popup. The old key is left exactly as it
 * is, so a rollback is just deleting the row this created. Once every app
 * build reads /api/app-open, addons.popup can be dropped separately.
 *
 *
 *   USAGE
 *
 *     node scripts/migrateLegacyPopup.js                      # dry run
 *     node scripts/migrateLegacyPopup.js --commit --active    # write, live
 *     node scripts/migrateLegacyPopup.js --commit --draft     # write, off
 *
 *   Nothing is written without --commit. With --commit you must also pass
 *   exactly one of --active or --draft, because the two differ in what users
 *   see and there is no safe default:
 *
 *     --active  the banner goes live. The popup keeps showing exactly as it
 *               does now. Choose this to preserve current behaviour.
 *
 *     --draft   the banner is created switched off. The popup STOPS SHOWING,
 *               because creating any row disables the legacy fallback in
 *               services/popupBanner.js. Choose this if the old popup is
 *               placeholder content you never wanted live, then edit it in
 *               Settings > Popup Banner and switch it on when it is ready.
 *
 *   Options
 *     --frequency <every_open|once_per_day|once_per_user>
 *                 Default every_open, which is how the legacy popup behaved
 *                 (it had no frequency rule, so it showed on every launch).
 *     --label <text>
 *                 Button label. The legacy format stored only a link and no
 *                 label, and the model requires both or neither. Default
 *                 "Learn more".
 *     --org <id>  Limit to one organization. Default: all of them.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');

const { DashboardConfig, PopupBanner } = require('../models');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const valueOf = (f, fallback) => {
  const i = argv.indexOf(f);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
};

const COMMIT = has('--commit');
const ACTIVE = has('--active');
const DRAFT = has('--draft');
const FREQUENCY = valueOf('--frequency', 'every_open');
const LABEL = valueOf('--label', 'Learn more');
const ONLY_ORG = valueOf('--org', null);

const FREQUENCIES = ['every_open', 'once_per_day', 'once_per_user'];

const die = (msg) => {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
};

if (COMMIT && ACTIVE === DRAFT) {
  die('--commit needs exactly one of --active or --draft. See the header of this file for what each means.');
}
if (!FREQUENCIES.includes(FREQUENCY)) {
  die(`--frequency must be one of: ${FREQUENCIES.join(', ')}`);
}

/** The legacy shape, mapped onto the new model. */
const toBanner = (organizationId, popup) => ({
  organizationId,
  title: String(popup.title || '').trim(),
  description: String(popup.description || '').trim(),
  imageUrl: String(popup.imageUrl || '').trim(),
  // Both or neither, as the model requires.
  buttonLabel: popup.link ? LABEL : '',
  buttonLink: popup.link ? String(popup.link).trim() : '',
  frequency: FREQUENCY,
  audience: 'all',
  priority: 0,
  startsAt: null,
  endsAt: null,
  isActive: COMMIT ? ACTIVE : false,
  createdBy: null,
});

(async () => {
  const uri = process.env.MONGODB_URI;
  if (!uri) die('MONGODB_URI is not set. Run this from the backend root, with its .env in place.');

  await mongoose.connect(uri);
  console.log(`\nConnected. Mode: ${COMMIT ? `COMMIT (${ACTIVE ? 'active/live' : 'draft/off'})` : 'DRY RUN - nothing will be written'}`);

  const filter = ONLY_ORG ? { organizationId: new mongoose.Types.ObjectId(ONLY_ORG) } : {};
  const configs = await DashboardConfig.find(filter).lean();
  console.log(`Dashboard configs found: ${configs.length}\n`);

  let created = 0;
  let skipped = 0;

  for (const config of configs) {
    const org = config.organizationId;
    const popup = config.addons && typeof config.addons === 'object' ? config.addons.popup : null;
    const label = `org ${String(org)}`;

    if (!popup || typeof popup !== 'object') {
      console.log(`  SKIP  ${label}: no addons.popup`);
      skipped++;
      continue;
    }
    if (!popup.title && !popup.description && !popup.imageUrl) {
      console.log(`  SKIP  ${label}: addons.popup is empty`);
      skipped++;
      continue;
    }

    const existing = await PopupBanner.countDocuments({ organizationId: org });
    if (existing > 0) {
      console.log(`  SKIP  ${label}: already has ${existing} popup banner(s) - not touching them`);
      skipped++;
      continue;
    }

    const doc = toBanner(org, popup);

    // Title is required by the model; the legacy value may genuinely be blank.
    if (!doc.title) {
      console.log(`  SKIP  ${label}: legacy popup has no title, which the model requires. Set one in addons.popup first, or create the banner by hand.`);
      skipped++;
      continue;
    }

    console.log(`  ${COMMIT ? 'CREATE' : 'WOULD CREATE'}  ${label}`);
    console.log(`          title:       ${doc.title}`);
    console.log(`          description: ${doc.description || '(none)'}`);
    console.log(`          imageUrl:    ${doc.imageUrl || '(none)'}`);
    console.log(`          button:      ${doc.buttonLink ? `${doc.buttonLabel} -> ${doc.buttonLink}` : '(none)'}`);
    console.log(`          frequency:   ${doc.frequency}`);
    console.log(`          isActive:    ${doc.isActive}`);

    if (COMMIT) {
      const saved = await PopupBanner.create(doc);
      console.log(`          _id:         ${saved._id}`);
    }
    created++;
  }

  console.log(`\n${COMMIT ? 'Created' : 'Would create'}: ${created}    Skipped: ${skipped}`);

  if (!COMMIT && created > 0) {
    console.log('\nNothing was written. To apply, re-run with --commit and either');
    console.log('--active (popup keeps showing) or --draft (popup stops showing until');
    console.log('you switch it on in Settings > Popup Banner).');
  }
  if (COMMIT && created > 0) {
    console.log('\nTo undo: delete the banner in Settings > Popup Banner, or remove the');
    console.log('_id above. addons.popup was not modified, so the old popup returns.');
  }

  await mongoose.disconnect();
})().catch(async (err) => {
  console.error('\nFAILED:', err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
