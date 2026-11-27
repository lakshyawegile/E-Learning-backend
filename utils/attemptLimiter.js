/**
 * In-memory failed-attempt limiter.
 *
 * Guessing coupon codes already needs a logged-in account, so this is a
 * speed bump rather than a wall — enough that nobody can sit on the code box
 * and enumerate codes, while a real customer mistyping twice never notices.
 *
 * Deliberately not Redis-backed: one process, a short window, and losing the
 * counters on restart is harmless.
 */
const buckets = new Map();

const WINDOW_MS = 60 * 60 * 1000;
let lastSweep = Date.now();

const sweep = () => {
  const now = Date.now();
  if (now - lastSweep < WINDOW_MS) return;
  lastSweep = now;
  for (const [key, b] of buckets) {
    if (now - b.first > WINDOW_MS) buckets.delete(key);
  }
};

/** @returns {boolean} true when the caller still has attempts left */
const allow = (key, max = 8) => {
  sweep();
  const b = buckets.get(key);
  if (!b || Date.now() - b.first > WINDOW_MS) return true;
  return b.count < max;
};

const recordFailure = (key) => {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || now - b.first > WINDOW_MS) buckets.set(key, { first: now, count: 1 });
  else b.count += 1;
};

/** A correct code clears the slate, so one success undoes earlier fumbling. */
const reset = (key) => buckets.delete(key);

module.exports = { allow, recordFailure, reset };
