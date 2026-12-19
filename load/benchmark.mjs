// Runs the load test in three scenarios and records what happened, for the
// charts in the README. Needs the stack running: docker compose up -d --build --wait
//
//   node load/benchmark.mjs && node docs/charts/generate.mjs
//
// Each scenario runs three times; the run with the median p95 latency is kept.

import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const RUNS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const compose = (...args) => execFileSync('docker', ['compose', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sql = (query) => compose('exec', '-T', 'postgres', 'psql', '-U', 'booking', '-d', 'booking', '-Atc', query).trim();
const dbClockMs = () => Number(sql('SELECT round(extract(epoch FROM clock_timestamp()) * 1000)'));

function loadTest(env = {}) {
  const flags = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const args = ['compose', '--profile', 'load', 'run', '--rm', '--no-deps', ...flags, 'k6', 'run', '--quiet', '/scripts/flash-sale.js'];
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => {
      const result = out.match(/^RESULT (.*)$/m);
      const eventId = out.match(/Event ([0-9a-f-]{36})/);
      // 99 means a threshold was missed, which is a result worth keeping.
      if (!result || !eventId || ![0, 99].includes(code)) return reject(new Error(`k6 exited with ${code}\n${out}`));
      resolve({ ...JSON.parse(result[1]), passed: code === 0, eventId: eventId[1] });
    });
  });
}

/** Adds the order timeline (ms since the first order) and the final correctness counts. */
function withTimeline(run) {
  const timeline = JSON.parse(
    sql(`WITH o AS (
           SELECT *, min(created_at) OVER () AS t0 FROM orders WHERE event_id = '${run.eventId}')
         SELECT json_build_object(
           'startMs', (SELECT round(extract(epoch FROM min(t0)) * 1000) FROM o),
           'seats', (SELECT count(*) FROM seats WHERE event_id = '${run.eventId}'),
           'seatsSold', (SELECT count(*) FROM seats WHERE event_id = '${run.eventId}' AND status = 'SOLD'),
           'ordersPending', (SELECT count(*) FROM o WHERE status = 'PENDING_PAYMENT'),
           'doubleSold', (SELECT count(*) FROM (
              SELECT seat_id FROM order_seats s JOIN o ON o.id = s.order_id
               WHERE o.status = 'CONFIRMED' GROUP BY seat_id HAVING count(*) > 1) d),
           'orders', (SELECT json_agg(json_build_object(
              'reservedMs', round(extract(epoch FROM created_at - t0) * 1000),
              'settledMs', round(extract(epoch FROM updated_at - t0) * 1000),
              'status', status,
              'seats', (SELECT json_agg(x.label) FROM order_seats s JOIN seats x ON x.id = s.seat_id WHERE s.order_id = o.id)
            ) ORDER BY created_at) FROM o))`),
  );
  const { eventId, ...rest } = run;
  return { ...rest, ...timeline };
}

const median = (runs) => [...runs].sort((a, b) => a.holdP95Ms - b.holdP95Ms)[Math.floor(runs.length / 2)];

async function scenario(name, runOnce) {
  const runs = [];
  for (let i = 1; i <= RUNS; i++) {
    const run = withTimeline(await runOnce());
    console.log(`${name} ${i}/${RUNS}: ${run.attemptsPerSec}/s, p95 ${run.holdP95Ms} ms, double-sold ${run.doubleSold}, pending ${run.ordersPending}`);
    runs.push(run);
  }
  return { name, ...median(runs), allRuns: runs.map(({ attemptsPerSec, holdP95Ms, doubleSold, ordersPending }) => ({ attemptsPerSec, holdP95Ms, doubleSold, ordersPending })) };
}

async function killWorkerMidSale() {
  const before = Number(sql('SELECT count(*) FROM orders'));
  const test = loadTest({ ROWS: 40, SEATS_PER_ROW: 25, ITERATIONS: 15000 });
  test.catch(() => undefined); // reported when awaited below
  for (let i = 0; i < 600 && Number(sql('SELECT count(*) FROM orders')) < before + 200; i++) await sleep(50);
  compose('kill', '-s', 'SIGKILL', 'worker');
  const killedAt = dbClockMs();
  await sleep(4000);
  compose('start', 'worker');
  const restartedAt = dbClockMs();
  return { ...(await test), killedAt, restartedAt };
}

await loadTest(); // warm-up, not recorded
const baseline = await scenario('Baseline', loadTest);

const crash = await scenario('Worker killed mid-sale', killWorkerMidSale);
crash.killedMs = crash.killedAt - crash.startMs;
crash.restartedMs = crash.restartedAt - crash.startMs;

let redis;
compose('stop', 'redis');
try {
  redis = await scenario('Redis stopped', loadTest);
} finally {
  compose('start', 'redis');
}

const slim = ({ orders, startMs, killedAt, restartedAt, ...rest }) => rest;
const data = {
  measuredOn: new Date().toISOString().slice(0, 10),
  latencyTargetMs: 500,
  scenarios: [baseline, crash, redis].map(slim),
  baselineOrders: baseline.orders,
  crashOrders: crash.orders.map(({ reservedMs, settledMs }) => [reservedMs, settledMs]),
};
writeFileSync(new URL('../docs/charts/data.json', import.meta.url), JSON.stringify(data) + '\n');
console.log('Wrote docs/charts/data.json');
