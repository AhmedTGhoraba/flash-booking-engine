// k6 flash-sale load test.
//
// Many concurrent buyers fight over a small venue. Each virtual user tries to
// hold 1-2 random seats and, if it wins, checks out immediately. At the end we
// wait for the payment worker to drain and assert the correctness invariants
// reported by /events/:id/stats are all zero.
//
//   docker compose --profile load run --rm k6 run /scripts/flash-sale.js
//
// Tunables (env): BASE_URL, ROWS, SEATS_PER_ROW, VUS, ITERATIONS
// Needs ADMIN_EMAIL and ADMIN_PASSWORD to create the event (docker compose sets them).

import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const ROWS = Number(__ENV.ROWS || 10);
const SEATS_PER_ROW = Number(__ENV.SEATS_PER_ROW || 10);

const VUS = Number(__ENV.VUS || 300);

const holdsWon = new Counter('holds_won');
const holdsLost = new Counter('holds_lost');
const checkoutsAccepted = new Counter('checkouts_accepted');
const unexpected = new Counter('unexpected_responses');
const holdLatency = new Trend('hold_latency', true);
// Wall-clock start/end of every attempt, so throughput covers only the sale
// itself and not account creation or the wait for payments to settle.
const saleClock = new Trend('sale_clock');

// 409 (seat taken) and 410 (hold expired) are expected business outcomes, not failures.
http.setResponseCallback(http.expectedStatuses(200, 201, 202, 409, 410));

export const options = {
  scenarios: {
    flash_sale: {
      executor: 'shared-iterations',
      vus: VUS,
      iterations: Number(__ENV.ITERATIONS || 6000),
      maxDuration: '3m',
    },
  },
  thresholds: {
    unexpected_responses: ['count==0'],
    http_req_failed: ['rate<0.01'],
    hold_latency: ['p(95)<500'],
    // Every check must pass, including the invariants and "no stuck orders" in teardown.
    checks: ['rate==1'],
  },
};

const json = { headers: { 'Content-Type': 'application/json' } };

function uuid() {
  // RFC4122-ish v4, good enough for idempotency keys in a load test.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function bearer(res) {
  if (res.status >= 300) throw new Error(`Auth failed: ${res.status} ${res.body}`);
  return `Bearer ${res.json('accessToken')}`;
}

/** One real account per virtual user. */
function registerBuyers() {
  const run = uuid();
  const tokens = [];
  while (tokens.length < VUS) {
    const size = Math.min(10, VUS - tokens.length);
    const batch = Array.from({ length: size }, (_, i) => [
      'POST',
      `${BASE}/auth/register`,
      JSON.stringify({ email: `buyer-${tokens.length + i}-${run}@example.com`, password: uuid() }),
      json,
    ]);
    http.batch(batch).forEach((res) => tokens.push(bearer(res)));
  }
  return tokens;
}

export function setup() {
  const admin = bearer(
    http.post(`${BASE}/auth/login`, JSON.stringify({ email: __ENV.ADMIN_EMAIL, password: __ENV.ADMIN_PASSWORD }), json),
  );
  const buyers = registerBuyers();
  const res = http.post(
    `${BASE}/events`,
    JSON.stringify({
      name: `Flash sale ${new Date().toISOString()}`,
      startsAt: new Date(Date.now() + 7 * 86400000).toISOString(),
      layout: { rows: ROWS, seatsPerRow: SEATS_PER_ROW, priceCents: 4900 },
    }),
    { headers: { ...json.headers, Authorization: admin } },
  );
  if (res.status !== 201) throw new Error(`Failed to create event: ${res.status} ${res.body}`);
  const eventId = res.json('id');
  const seats = http.get(`${BASE}/events/${eventId}/seats?limit=1000`).json('seats').map((s) => s.id);
  console.log(`Event ${eventId} with ${seats.length} seats`);
  return { eventId, seats, admin, buyers };
}

export default function (data) {
  saleClock.add(Date.now());
  attempt(data);
  saleClock.add(Date.now());
}

function attempt(data) {
  const Authorization = data.buyers[(exec.vu.idInTest - 1) % data.buyers.length];
  const count = Math.random() < 0.7 ? 1 : 2;
  const picks = new Set();
  while (picks.size < count) picks.add(data.seats[Math.floor(Math.random() * data.seats.length)]);

  const hold = http.post(
    `${BASE}/events/${data.eventId}/holds`,
    JSON.stringify({ seatIds: [...picks] }),
    { headers: { ...json.headers, Authorization, 'Idempotency-Key': uuid() }, tags: { name: 'hold' } },
  );
  holdLatency.add(hold.timings.duration);

  if (hold.status === 409) {
    holdsLost.add(1);
    return;
  }
  if (!check(hold, { 'hold created': (r) => r.status === 201 })) {
    unexpected.add(1);
    return;
  }
  holdsWon.add(1);

  const checkout = http.post(`${BASE}/holds/${hold.json('holdId')}/checkout`, null, {
    headers: { Authorization, 'Idempotency-Key': uuid() },
    tags: { name: 'checkout' },
  });
  if (check(checkout, { 'checkout accepted': (r) => r.status === 202 })) checkoutsAccepted.add(1);
  else unexpected.add(1);
}

export function teardown(data) {
  // Give the outbox relay and payment worker time to finish.
  let stats;
  for (let i = 0; i < 60; i++) {
    stats = http.get(`${BASE}/events/${data.eventId}/stats`, { headers: { Authorization: data.admin } }).json();
    if (!stats.orders.PENDING_PAYMENT) break;
    sleep(1);
  }
  console.log(`Final stats: ${JSON.stringify(stats)}`);
  const inv = stats.invariants;
  check(inv, {
    'invariants hold': (i) => i.doubleSoldSeats === 0 && i.soldWithoutConfirmedOrder === 0 && i.confirmedSeatsNotSold === 0,
  });
  check(stats, {
    'no orders stuck in PENDING_PAYMENT': (s) => !s.orders.PENDING_PAYMENT,
    'never sold more seats than exist': (s) => (s.seats.SOLD || 0) <= ROWS * SEATS_PER_ROW,
  });
}

export function handleSummary(data) {
  const value = (metric, stat) => data.metrics[metric]?.values[stat] ?? 0;
  const seconds = (value('sale_clock', 'max') - value('sale_clock', 'min')) / 1000;
  const result = {
    attempts: value('iterations', 'count'),
    attemptsPerSec: Math.round(value('iterations', 'count') / seconds),
    holdsWon: value('holds_won', 'count'),
    holdsLost: value('holds_lost', 'count'),
    unexpected: value('unexpected_responses', 'count'),
    holdP50Ms: Math.round(value('hold_latency', 'med')),
    holdP95Ms: Math.round(value('hold_latency', 'p(95)')),
  };
  const passed = Object.values(data.metrics).every((m) => Object.values(m.thresholds ?? {}).every((t) => t.ok));
  const lines = Object.entries(result).map(([k, v]) => `  ${k.padEnd(16)}${v}`);
  return { stdout: `\n${passed ? 'PASSED' : 'FAILED: a threshold was crossed'}\n${lines.join('\n')}\nRESULT ${JSON.stringify(result)}\n` };
}
