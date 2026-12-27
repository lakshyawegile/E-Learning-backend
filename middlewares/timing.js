/**
 * One line per request: method, route, status, time and bytes sent.
 *
 *   [timing] GET /api/courses/:courseId 200 143ms 5120B
 *
 * Kept apart from the API logger, which writes whole response bodies (tokens
 * included). This records the route pattern only: no ids, query or body.
 * On by default; TIMING_LOG=off in .env turns it off.
 * Summarise a log file with: node scripts/slowRoutes.js <file>
 */
const enabled = String(process.env.TIMING_LOG || 'on').trim().toLowerCase() !== 'off';

const timing = (req, res, next) => {
  if (!enabled) return next();

  const start = process.hrtime.bigint();
  let bytes = 0;
  const count = (chunk, encoding) => {
    if (!chunk || typeof chunk === 'function') return;
    bytes += Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : undefined);
  };

  const { write, end } = res;
  res.write = function (chunk, encoding, cb) {
    count(chunk, encoding);
    return write.call(this, chunk, encoding, cb);
  };
  res.end = function (chunk, encoding, cb) {
    count(chunk, encoding);
    return end.call(this, chunk, encoding, cb);
  };

  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    // Without a matched route, the URL could be anything, so it is not recorded
    const route = req.route ? `${req.baseUrl}${req.route.path}`.replace(/(.)\/$/, '$1') : '(no route)';
    console.log(`[timing] ${req.method} ${route} ${res.statusCode} ${Math.round(ms)}ms ${bytes}B`);
  });

  next();
};

module.exports = timing;
