// Fixtures for the SKU-diff sell-through model.
//
// The expensive failure here is a window measured against the wrong clock. A
// brand the crawl could not reach keeps its stored SKUs and comes back days
// later, while the state file itself was written hours ago. Measuring that
// brand against the file books days of departures as one day's and then scales
// the result up to a 24h rate, which is how a quiet market turns into a
// fabricated sell-off. On 2026-12-11 seven Rebag brands were in exactly that
// position, Louis Vuitton nine days deep.
import assert from 'node:assert/strict';
import { diffLive, median } from '../src/lib/sellthrough.mjs';

const H = 3600000;
const at = ms => new Date(Date.parse('2026-12-11T12:00:00Z') - ms).toISOString();
const NOW = new Date('2026-12-11T12:00:00Z');

// One brand, `n` SKUs numbered from `from`.
const cap = (brand, from, n, extra = {}) => ({
  brand,
  live: n,
  skus: Array.from({ length: n }, (_, i) => ({
    sku: `S${from + i}`, brand, price: 1000, listed: '2026-01-01', ...extra
  }))
});

// A stored brand holding SKUs S1..Sn.
const stored = (n, day = '2026-01-01') => Object.fromEntries(
  Array.from({ length: n }, (_, i) => [`S${i + 1}`, { f: day, l: day, p: 1000 }])
);

// --- the first run establishes state, it does not invent sales --------------

const first = diffLive(null, [cap('Hermès', 1, 10)], '2026-12-11', new Map(), NOW);
assert.equal(first.baseline, true, 'no prior state is a baseline, not a reading');
assert.equal(first.brands['Hermès'].departures, 0);
assert.equal(first.brands['Hermès'].turnoverPct, null, 'a baseline cannot have a turnover');
assert.equal(first.brands['Hermès'].arrivals, 10);
assert.ok(first.nextState.brandsAt['Hermès'], 'every captured brand must be stamped');

// --- the ordinary case: one brand, one day ----------------------------------

// 100 stored, 90 still live, so 10 departed over a 24h window.
const day = diffLive(
  { date: '2026-12-10', capturedAt: at(24 * H), brands: { 'Hermès': stored(100) }, brandsAt: { 'Hermès': at(24 * H) } },
  [cap('Hermès', 1, 90)], '2026-12-11', new Map(), NOW
);
assert.equal(day.brands['Hermès'].departures, 10);
assert.equal(day.brands['Hermès'].turnoverPct, 10, '10 of 100 cleared');
assert.equal(day.brands['Hermès'].windowHours, 24);
assert.equal(day.brands['Hermès'].turnoverPctPerDay, 10, 'a 24h window needs no scaling');

// A short window scales up, which is the behaviour the file-level guard was
// written for and must survive the move to per-brand windows.
const half = diffLive(
  { date: '2026-12-10', capturedAt: at(12 * H), brands: { 'Hermès': stored(100) }, brandsAt: { 'Hermès': at(12 * H) } },
  [cap('Hermès', 1, 90)], '2026-12-11', new Map(), NOW
);
assert.equal(half.brands['Hermès'].windowHours, 12);
assert.equal(half.brands['Hermès'].turnoverPctPerDay, 20, '10% in 12h is 20% a day');

// --- the regression: a brand staler than the file it lives in ---------------

// This is the 2026-12-11 shape exactly. The file was written 1.1h ago because
// Hermes and Chanel were captured then, but Louis Vuitton was last reached
// nine days earlier and carried forward every run since. Measuring it against
// the file would call nine days of clearance a single day's trade.
const prev = {
  date: '2026-12-11',
  capturedAt: at(1.1 * H),
  brands: { 'Hermès': stored(100), 'Louis Vuitton': stored(100) },
  brandsAt: { 'Hermès': at(1.1 * H), 'Louis Vuitton': at(9 * 24 * H) }
};
const mixed = diffLive(prev, [cap('Louis Vuitton', 1, 70)], '2026-12-11', new Map(), NOW);
const lv = mixed.brands['Louis Vuitton'];
assert.equal(lv.departures, 30);
assert.equal(lv.turnoverPct, 30, 'the observed figure is what was observed');
assert.equal(lv.windowHours, 216, 'nine days, taken from the brand and not the file');
assert.equal(lv.turnoverPctPerDay, 3.33, '30% over nine days is 3.3% a day, not 30%');
// The bug being fixed: the file-level window would have read 1.1h and turned
// 30% into well over 600% a day, which notify would then alert on as
// impossible while the market was in fact perfectly calm.
assert.ok(lv.turnoverPctPerDay < 10, 'and must not trip the implausibility check');

// --- past the ceiling, publish nothing rather than a guess ------------------

const ancient = diffLive(
  { date: '2026-11-01', capturedAt: at(1 * H), brands: { 'Goyard': stored(100) }, brandsAt: { 'Goyard': at(30 * 24 * H) } },
  [cap('Goyard', 1, 40, { handle: 'handbags-goyard-saint-louis-123456789' })], '2026-12-11', new Map(), NOW
);
const gy = ancient.brands['Goyard'];
assert.equal(gy.turnoverPct, null, 'a 30-day gap cannot be stated as a rate');
assert.equal(gy.turnoverPctPerDay, null);
assert.equal(gy.departures, 0, 'and its departures must not be booked to one day');
assert.deepEqual(gy.events, [], 'nor reach the model rollup as sales');
assert.equal(gy.staleHours, 720, 'the reason is recorded rather than hidden');
assert.equal(gy.live, 40, 'the live count is still a fact and still reported');

// Crucially the history survives: refusing to publish a rate must not reset
// the SKUs, or firstSeen is destroyed and every overdue age restarts at zero.
assert.equal(ancient.nextState.brands['Goyard']['S1'].f, '2026-01-01', 'firstSeen must be carried, not reset');
assert.equal(ancient.nextState.brands['Goyard']['S1'].h, 'handbags-goyard-saint-louis-123456789',
  'and the handle must still backfill');
assert.ok(ancient.nextState.brandsAt['Goyard'] > at(1 * H), 'the brand is restamped, so tomorrow reads normally');

// --- state written before brandsAt existed ----------------------------------

// Old files have no stamps. The file's own capturedAt is the only evidence
// available, and must be used rather than treating the brand as unmeasurable.
const legacy = diffLive(
  { date: '2026-12-10', capturedAt: at(24 * H), brands: { 'Chanel': stored(100) } },
  [cap('Chanel', 1, 95)], '2026-12-11', new Map(), NOW
);
assert.equal(legacy.brands['Chanel'].windowHours, 24, 'falls back to the file stamp');
assert.equal(legacy.brands['Chanel'].turnoverPctPerDay, 5);

// --- departures still carry what the digest needs ---------------------------

const withModels = diffLive(
  { date: '2026-12-10', capturedAt: at(24 * H),
    brands: { 'Hermès': { S1: { f: '2026-06-01', l: '2026-06-01', p: 9000, m: 'birkin-25' } } },
    brandsAt: { 'Hermès': at(24 * H) } },
  [cap('Hermès', 2, 1)], '2026-12-11', new Map(), NOW
);
assert.equal(withModels.brands['Hermès'].departures, 1);
assert.equal(withModels.byModel['birkin-25'].sold, 1, 'a departure is attributed after it has left');
assert.equal(withModels.byModel['birkin-25'].medianDaysToSell, 193);

assert.equal(median([3, 1, 2]), 2);
assert.equal(median([]), null);

console.log('[test] sellthrough: per-brand windows, stale baselines, carry-forward and model rollup passed');
