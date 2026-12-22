/**
 * Premium subscription plans (1 month, 3 months, ... ) as set in the dashboard.
 *
 * The same stored plan drives what the app shows and what Razorpay charges, so
 * the two can never disagree. A plan is identified by its duration ("90d"):
 * sub-document _ids are regenerated on every dashboard save, a duration is not.
 */
const LABELS = { 30: '1 Month', 90: '3 Months', 180: '6 Months', 365: '1 Year' };

const planId = (days) => `${days}d`;
const durationLabel = (days) => LABELS[days] || `${days} Days`;

/** Cleans the dashboard's input. Returns { plans } or { error }. */
function parsePlans(input) {
  if (!Array.isArray(input)) return { error: 'plans must be an array' };

  const seen = new Set();
  const plans = [];
  for (const p of input) {
    const durationDays = Number(p?.durationDays);
    const price = Number(p?.price);
    const originalPrice = Number(p?.originalPrice || 0);

    if (!Number.isInteger(durationDays) || durationDays < 1) {
      return { error: 'Every plan needs a duration in whole days' };
    }
    const label = durationLabel(durationDays);
    if (seen.has(durationDays)) return { error: `There are two ${label} plans` };
    seen.add(durationDays);

    // Razorpay's minimum charge is Rs.1
    if (!Number.isFinite(price) || price < 1) return { error: `Enter a price for the ${label} plan` };
    if (!Number.isFinite(originalPrice) || originalPrice < 0) {
      return { error: `Original price of the ${label} plan is not a valid number` };
    }

    plans.push({
      durationDays,
      price,
      originalPrice,
      badge: String(p?.badge || '').trim(),
      isActive: p?.isActive === undefined ? true : Boolean(p.isActive),
    });
  }

  plans.sort((a, b) => a.durationDays - b.durationDays);
  return { plans };
}

const serializePlan = (p) => ({
  id: planId(p.durationDays),
  durationDays: p.durationDays,
  label: durationLabel(p.durationDays),
  price: p.price,
  originalPrice: p.originalPrice || 0,
  badge: p.badge || '',
  isActive: p.isActive !== false,
});

/** Shortest first. Switched-off plans only when asked for (the dashboard). */
const serializePlans = (plans, { includeInactive = false } = {}) => (plans || [])
  .filter((p) => includeInactive || p.isActive !== false)
  .sort((a, b) => a.durationDays - b.durationDays)
  .map(serializePlan);

module.exports = { parsePlans, serializePlans, planId, durationLabel };
