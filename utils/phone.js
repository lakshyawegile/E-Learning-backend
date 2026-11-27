/**
 * Phone numbers reach us in every shape a human can type: "+91 98765 43210",
 * "098765-43210", "919876543210". They are the key the coupon member list is
 * built on, so a mismatch in formatting silently locks a paying customer out.
 *
 * Everything is reduced to the last 10 digits — the Indian subscriber number —
 * on both write and read, so every variant collapses to one comparable value.
 */
const normalizeMobile = (raw) => {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
};

/** A valid Indian mobile: 10 digits, not starting 0-5. */
const isValidMobile = (raw) => /^[6-9]\d{9}$/.test(normalizeMobile(raw));

/**
 * For error messages and logs. Showing the customer which number we actually
 * checked is what lets support spot "signed up on a different SIM" instantly,
 * instead of trading three messages to find out.
 */
const maskMobile = (raw) => {
  const n = normalizeMobile(raw);
  return n.length >= 4 ? `••••${n.slice(-4)}` : '';
};

module.exports = { normalizeMobile, isValidMobile, maskMobile };
