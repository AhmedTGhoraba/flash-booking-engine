// Draws the README charts from data.json:  node docs/charts/generate.mjs
//
// GitHub shows README images as plain <img>, so scripts don't run. Everything
// moves with CSS keyframes inside the SVG. Each chart's resting state is its
// final frame, which is what people with reduced motion turned on will see.

import { readFileSync, writeFileSync } from 'node:fs';

const here = (file) => new URL(file, import.meta.url);
const data = JSON.parse(readFileSync(here('data.json'), 'utf8'));
const [baseline, crash, redis] = data.scenarios;

const THEMES = {
  light: { surface: '#ffffff', border: '#d1d9e0', ink: '#191919', muted: '#666666', grid: '#e7e7e7', axis: '#c2c2c2', blue: '#257de0', orange: '#f47230' },
  dark: { surface: '#0d1117', border: '#30363d', ink: '#efefef', muted: '#9c9c9c', grid: '#262c34', axis: '#474747', blue: '#338ced', orange: '#e76624' },
};

const fmt = (n) => n.toLocaleString('en-US');
const secs = (ms) => (ms / 1000).toFixed(1);
const r2 = (n) => Math.round(n * 100) / 100;

// Every chart loops on the same plan: play, hold the final frame, start over.
const CYCLE_S = 14;
const PLAY_FROM = 3;
const PLAY_TO = 65;
const at = (fraction) => r2(PLAY_FROM + (PLAY_TO - PLAY_FROM) * Math.min(1, Math.max(0, fraction)));

function svg(t, { width = 800, height, title, desc, css, body }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="title desc">
<title id="title">${title}</title>
<desc id="desc">${desc}</desc>
<style>
text { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 15px; fill: ${t.muted}; }
.h { font-size: 20px; font-weight: 600; fill: ${t.ink}; }
.v { font-weight: 600; fill: ${t.ink}; }
.hero { font-size: 64px; font-weight: 600; fill: ${t.ink}; }
.big { font-size: 26px; font-weight: 600; fill: ${t.ink}; }
.a { animation-duration: ${CYCLE_S}s; animation-iteration-count: infinite; animation-timing-function: linear; }
.step { animation-timing-function: step-end; }
${css}
@media (prefers-reduced-motion: reduce) { .a { animation: none; } }
</style>
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="${t.surface}" stroke="${t.border}"/>
${body}
</svg>
`;
}

/** Text that steps through `values` during playback: a strip of lines behind a one-line window. */
function counter(id, values, { x, y, cls, size }) {
  const line = Math.ceil(size * 1.3);
  const frames = values.map((v, i) => [at(i / (values.length - 1)), v]);
  const strip = [];
  const stops = [];
  for (const [pct, v] of frames) {
    if (strip.at(-1) !== v) strip.push(v);
    stops.push(`${pct}% { transform: translateY(${-(strip.length - 1) * line}px); }`);
  }
  const rest = -(strip.length - 1) * line;
  return {
    css: `#${id} { transform: translateY(${rest}px); animation-name: ${id}; }
@keyframes ${id} { 0% { transform: translateY(0); } ${stops.join(' ')} 100% { transform: translateY(${rest}px); } }`,
    body: `<clipPath id="${id}-w"><rect x="${x - 2}" y="${r2(y - size)}" width="200" height="${line}"/></clipPath>
<g clip-path="url(#${id}-w)"><g id="${id}" class="a step">${strip.map((v, i) => `<text class="${cls}" x="${x}" y="${y + i * line}">${fmt(v)}</text>`).join('')}</g></g>`,
  };
}

// ---------------------------------------------------------------- seat map

function seatMap(t) {
  const orders = data.baselineOrders;
  const end = Math.max(...orders.map((o) => o.settledMs));
  const CELL = 27;
  const PITCH = 33;
  const X = 32;
  const Y = 92;

  const css = [];
  const cells = [];
  for (let row = 1; row <= 10; row++) {
    for (let col = 1; col <= 10; col++) {
      const label = `R${row}-S${col}`;
      const id = `s${row}-${col}`;
      const events = orders
        .filter((o) => o.seats.includes(label))
        .flatMap((o) => [
          [o.reservedMs, t.orange],
          [o.settledMs, o.status === 'CONFIRMED' ? t.blue : t.grid],
        ])
        .sort((a, b) => a[0] - b[0]);
      let fill = t.grid;
      const stops = [`0% { fill: ${fill}; }`];
      for (const [ms, next] of events) {
        const p = at(ms / end);
        stops.push(`${p}% { fill: ${fill}; transform: scale(1); }`, `${r2(p + 0.5)}% { fill: ${next}; transform: scale(1.14); }`, `${r2(p + 1.4)}% { fill: ${next}; transform: scale(1); }`);
        fill = next;
      }
      stops.push(`100% { fill: ${fill}; }`);
      css.push(`#${id} { fill: ${fill}; animation-name: ${id}; } @keyframes ${id} { ${stops.join(' ')} }`);
      cells.push(`<rect id="${id}" class="a seat" x="${X + (col - 1) * PITCH}" y="${Y + (row - 1) * PITCH}" width="${CELL}" height="${CELL}" rx="5"/>`);
    }
  }

  const FRAMES = 90;
  const seatsWhere = (test) => orders.filter(test).reduce((n, o) => n + o.seats.length, 0);
  const samples = Array.from({ length: FRAMES + 1 }, (_, i) => (end * i) / FRAMES);
  const sold = counter('sold', samples.map((ms) => seatsWhere((o) => o.status === 'CONFIRMED' && o.settledMs <= ms)), { x: 420, y: 148, cls: 'hero', size: 64 });
  const held = counter('held', samples.map((ms) => seatsWhere((o) => o.reservedMs <= ms && o.settledMs > ms)), { x: 420, y: 242, cls: 'big', size: 26 });
  const speed = end / 1000 / ((CYCLE_S * (PLAY_TO - PLAY_FROM)) / 100);

  const key = (color, x, y) => `<rect x="${x}" y="${y - 12}" width="14" height="14" rx="3" fill="${color}"/>`;
  css.push(`.seat { transform-box: fill-box; transform-origin: center; }`, sold.css, held.css);
  css.push(`#bar { transform-origin: 420px 0; animation-name: bar; } @keyframes bar { 0%, ${PLAY_FROM}% { transform: scaleX(0); } ${PLAY_TO}%, 100% { transform: scaleX(1); } }`);

  return svg(t, {
    height: 446,
    title: `${fmt(baseline.attempts)} purchase attempts on ${baseline.seats} seats`,
    desc: `Replay of a measured load test. All ${baseline.seatsSold} seats sell within ${secs(end)} seconds and ${baseline.doubleSold} are sold twice.`,
    css: css.join('\n'),
    body: `<text class="h" x="32" y="42">${fmt(baseline.attempts)} purchase attempts, ${baseline.seats} seats</text>
<text x="32" y="66">A real run, replayed at ${speed.toFixed(1)}× speed. Each square is a seat.</text>
${cells.join('\n')}
${sold.body}
${key(t.blue, 420, 180)}<text x="442" y="180">seats sold</text>
${held.body}
${key(t.orange, 420, 268)}<text x="442" y="268">reserved, waiting for payment</text>
<text class="big" x="420" y="330">${baseline.doubleSold}</text><text x="420" y="354">seats sold twice</text>
<text class="big" x="600" y="330">${fmt(baseline.attemptsPerSec)}</text><text x="600" y="354">attempts per second</text>
<rect x="420" y="392" width="348" height="4" rx="2" fill="${t.grid}"/>
<rect id="bar" class="a" x="420" y="392" width="348" height="4" rx="2" fill="${t.axis}"/>
<text x="420" y="417">0 s</text><text x="768" y="417" text-anchor="end">${secs(end)} s</text>`,
  });
}

// ---------------------------------------------------------- crash recovery

function recovery(t) {
  const orders = data.crashOrders;
  const end = Math.max(...orders.map(([, settled]) => settled));
  const pendingAt = (ms) => orders.filter(([reserved, settled]) => reserved <= ms && settled > ms).length;
  const xMax = Math.ceil((end + 300) / 1000) * 1000;
  const points = [];
  for (let ms = 0; ms < end; ms += 50) points.push([ms, pendingAt(ms)]);
  points.push([end, 0], [xMax, 0]);
  const peak = points.reduce((best, p) => (p[1] > best[1] ? p : best));

  const L = 64, R = 768, T = 112, B = 330;
  const yMax = Math.ceil((peak[1] * 1.12) / 200) * 200;
  const x = (ms) => r2(L + ((R - L) * ms) / xMax);
  const y = (n) => r2(B - ((B - T) * n) / yMax);
  const path = points.map(([ms, n], i) => `${i ? 'L' : 'M'}${x(ms)} ${y(n)}`).join('');

  const yTicks = Array.from({ length: yMax / 200 + 1 }, (_, i) => i * 200);
  const xTicks = Array.from({ length: Math.floor(xMax / 2000) + 1 }, (_, i) => i * 2000);
  const dotStops = Array.from({ length: 81 }, (_, i) => {
    const ms = (xMax * i) / 80;
    return `${at(i / 80)}% { transform: translate(${x(ms)}px, ${y(pendingAt(ms))}px); }`;
  });
  const appear = (id, ms) => {
    const p = at(ms / xMax);
    return `#${id} { animation-name: ${id}; } @keyframes ${id} { 0%, ${p}% { opacity: 0; } ${r2(p + 2)}%, 100% { opacity: 1; } }`;
  };
  const down = (crash.restartedMs - crash.killedMs) / 1000;

  return svg(t, {
    height: 384,
    title: 'Orders waiting for payment while the worker is killed and restarted',
    desc: `The worker is killed ${secs(crash.killedMs)} seconds in and restarted at ${secs(crash.restartedMs)} seconds. Waiting orders peak at ${fmt(peak[1])} and reach 0 by ${secs(end)} seconds.`,
    css: `#curtain { transform: translateX(${R - L}px); animation-name: curtain; }
@keyframes curtain { 0%, ${PLAY_FROM}% { transform: translateX(0); } ${PLAY_TO}%, 100% { transform: translateX(${R - L}px); } }
#dot { transform: translate(${x(xMax)}px, ${y(0)}px); animation-name: dot; }
@keyframes dot { 0% { transform: translate(${x(0)}px, ${y(0)}px); } ${dotStops.join(' ')} 100% { transform: translate(${x(xMax)}px, ${y(0)}px); } }
${appear('band', crash.killedMs)}
${appear('peak', peak[0])}
${appear('done', end)}`,
    body: `<text class="h" x="32" y="42">Kill the worker mid-sale: orders wait, none are lost</text>
<text x="32" y="66">Orders waiting for payment, by seconds since the first order</text>
<g id="band" class="a"><rect x="${x(crash.killedMs)}" y="${T}" width="${r2(x(crash.restartedMs) - x(crash.killedMs))}" height="${B - T}" fill="${t.grid}" opacity="0.6"/>
<text class="v" x="${x(crash.killedMs)}" y="${T - 12}">Worker down for ${down.toFixed(1)} s</text></g>
<clipPath id="plot"><rect x="${L}" y="${T}" width="${R - L}" height="${B - T + 2}"/></clipPath>
<g clip-path="url(#plot)">
<path d="${path}L${x(xMax)} ${B}L${x(0)} ${B}Z" fill="${t.blue}" opacity="0.12"/>
<path d="${path}" fill="none" stroke="${t.blue}" stroke-width="2" stroke-linejoin="round"/>
<g id="curtain" class="a"><rect x="${L}" y="${T}" width="${R - L}" height="${B - T + 2}" fill="${t.surface}"/></g></g>
${yTicks.map((n) => `<line x1="${L}" x2="${R}" y1="${y(n)}" y2="${y(n)}" stroke="${n ? t.grid : t.axis}"/><text x="${L - 10}" y="${y(n) + 5}" text-anchor="end">${fmt(n)}</text>`).join('\n')}
${xTicks.map((ms) => `<text x="${x(ms)}" y="${B + 24}" text-anchor="middle">${ms / 1000}${ms ? '' : ' s'}</text>`).join('')}
<g id="peak" class="a"><circle cx="${x(peak[0])}" cy="${y(peak[1])}" r="5" fill="${t.blue}" stroke="${t.surface}" stroke-width="2"/><text class="v" x="${x(peak[0]) + 12}" y="${y(peak[1]) - 8}">${fmt(peak[1])} waiting</text></g>
<text id="done" class="a v" x="${R}" y="${B - 14}" text-anchor="end">All settled at ${secs(end)} s</text>
<circle id="dot" class="a" r="5" fill="${t.blue}" stroke="${t.surface}" stroke-width="2"/>`,
  });
}

// -------------------------------------------------------------- comparison

function comparison(t) {
  const rows = [baseline, crash, redis];
  const css = [];
  const panel = (id, x0, heading, pick, unit, max, target) => {
    const W = 300;
    const w = (v) => r2((W * v) / max);
    const out = [`<text class="v" x="${x0}" y="84">${heading}</text>`];
    rows.forEach((s, i) => {
      const y = 112 + i * 62;
      const v = pick(s);
      const bar = `${id}${i}`;
      const from = PLAY_FROM + i * 3;
      css.push(`#${bar} { transform-origin: ${x0}px 0; animation-name: ${bar}; animation-timing-function: cubic-bezier(.2,.7,.2,1); } @keyframes ${bar} { 0%, ${from}% { transform: scaleX(0); } ${from + 10}%, 100% { transform: scaleX(1); } }`);
      css.push(`#${bar}v { animation-name: ${bar}v; } @keyframes ${bar}v { 0%, ${from + 8}% { opacity: 0; } ${from + 11}%, 100% { opacity: 1; } }`);
      out.push(
        `<text x="${x0}" y="${y}">${s.name}</text>`,
        `<path id="${bar}" class="a" d="M${x0} ${y + 10}h${w(v) - 4}a4 4 0 0 1 4 4v10a4 4 0 0 1 -4 4h${-(w(v) - 4)}z" fill="${t.blue}"/>`,
        `<line x1="${x0}" x2="${x0}" y1="${y + 7}" y2="${y + 31}" stroke="${t.axis}"/>`,
        `<text id="${bar}v" class="a v" x="${x0 + w(v) + 8}" y="${y + 24}">${fmt(v)}${unit}</text>`,
      );
    });
    if (target) {
      const tx = x0 + w(target);
      out.push(`<line x1="${tx}" x2="${tx}" y1="104" y2="276" stroke="${t.muted}" stroke-width="1.5" stroke-dasharray="6 4"/>`, `<text x="${tx}" y="296" text-anchor="middle">Target: ${target} ms</text>`);
    }
    return out.join('\n');
  };
  const maxRate = Math.max(...rows.map((s) => s.attemptsPerSec));
  const maxLatency = Math.max(data.latencyTargetMs, ...rows.map((s) => s.holdP95Ms));
  const left = panel('r', 32, 'Attempts handled per second', (s) => s.attemptsPerSec, '', maxRate);
  const right = panel('l', 420, 'Time to reserve a seat (95th percentile)', (s) => s.holdP95Ms, ' ms', maxLatency * 1.02, data.latencyTargetMs);
  return svg(t, {
    height: 318,
    title: 'Speed in each scenario',
    desc: rows.map((s) => `${s.name}: ${fmt(s.attemptsPerSec)} attempts per second, 95th percentile ${s.holdP95Ms} ms.`).join(' '),
    css: css.join('\n'),
    body: `<text class="h" x="32" y="42">Losing the worker barely slows sales. Losing Redis does.</text>\n${left}\n${right}`,
  });
}

for (const [name, t] of Object.entries(THEMES)) {
  for (const [chart, draw] of Object.entries({ 'seat-map': seatMap, recovery, comparison })) {
    writeFileSync(here(`${chart}-${name}.svg`), draw(t));
  }
}
console.log('Wrote 6 charts');
