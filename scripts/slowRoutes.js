/**
 * Lists the slowest routes from the [timing] lines in a server log.
 *
 *   node scripts/slowRoutes.js server.log
 *   cat *.log | node scripts/slowRoutes.js
 *
 * Sorted by p95, the time that 95% of requests to a route came in under.
 */
const fs = require('fs');

const input = fs.readFileSync(process.argv[2] || 0, 'utf8');
const routes = new Map();

for (const line of input.split('\n')) {
  const m = /\[timing\] (\S+ .+?) (\d{3}) (\d+)ms (\d+)B/.exec(line);
  if (!m) continue;
  const stats = routes.get(m[1]) || { times: [], bytes: 0 };
  stats.times.push(Number(m[3]));
  stats.bytes += Number(m[4]);
  routes.set(m[1], stats);
}

const at = (sorted, share) => sorted[Math.ceil(sorted.length * share) - 1];

const rows = [...routes].map(([route, { times, bytes }]) => {
  times.sort((a, b) => a - b);
  return {
    route,
    requests: times.length,
    'p50 ms': at(times, 0.5),
    'p95 ms': at(times, 0.95),
    'avg KB': Number((bytes / times.length / 1024).toFixed(1)),
  };
});

console.table(rows.sort((a, b) => b['p95 ms'] - a['p95 ms']).slice(0, 15));
