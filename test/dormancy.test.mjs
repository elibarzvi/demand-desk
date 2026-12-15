// Dormancy judged by the upstream write stamp rather than by our own hash of the
// payload.
//
// The hash-based detector in derive.mjs is blind in a way that showed up on
// 2026-12-15: adding `lastWrite` and `inventoryUnpriced` to the Mirror capture
// changed the hashed key set, so a 76-day freeze read as 0 unchanged days and the
// staleness alert disappeared on the one morning nothing upstream had changed at
// all. Any field added to any source does the same. These pin the behaviour that
// cannot be reset that way, on both halves: the alert that states the dormancy and
// the notification that announces the day it ends.
import assert from 'node:assert/strict';
import { buildAlerts } from '../scripts/derive.mjs';
import { upstreamWriteRecoveries } from '../scripts/notify.mjs';

let n = 0;
const ok = (name, fn) => { fn(); n++; };

const DATE = '2026-12-15';
// No series, so nothing here can raise a market alert and every alert returned is
// the one under test.
const snap = (sources) => ({ date: DATE, sources });
const dormant = (sources) => buildAlerts({}, snap(sources), []).filter(a => a.type === 'dormant-source');

ok('a stamp older than the source limit raises the alert', () => {
  const a = dormant({ mirror: { lastWrite: '2026-09-29T19:35:13.208Z' } });
  assert.equal(a.length, 1, 'mirror is 77 days stale against a 30-day limit');
  assert.equal(a[0].series, 'mirror');
  assert.equal(a[0].lastWrite, '2026-09-29T19:35:13.208Z');
  assert.equal(a[0].dormantDays, 77);
  assert.match(a[0].message, /not been written to upstream in 77 days/);
  assert.match(a[0].message, /newest record 2026-09-29/);
});

ok('it fires on the first capture, with no streak to accumulate', () => {
  // The whole point: `snaps` is empty, so there is no history to infer from and
  // the hash-based detector would have nothing to say.
  const a = buildAlerts({}, snap({ mirror: { lastWrite: '2026-09-29T19:35:13.208Z' } }), []);
  assert.equal(a.filter(x => x.type === 'dormant-source').length, 1,
    'a single capture is enough, because the stamp carries its own history');
});

ok('a stamp inside the limit says nothing', () => {
  assert.equal(dormant({ mirror: { lastWrite: '2026-12-01T00:00:00.000Z' } }).length, 0,
    '14 days is well inside mirror\'s 30-day limit');
});

ok('the threshold is the source\'s own, not one global number', () => {
  // mirror: 30, anything unlisted: 3. A 10-day-old stamp is fine for mirror and
  // long overdue for a source that is supposed to move daily.
  const tenDays = '2026-12-05T00:00:00.000Z';
  assert.equal(dormant({ mirror: { lastWrite: tenDays } }).length, 0, 'quiet by design');
  assert.equal(dormant({ ebay: { lastWrite: tenDays } }).length, 1, 'not quiet by design');
});

ok('it never takes a high-severity slot', () => {
  // True every day until the source writes again, so at 'high' it would both
  // occupy a headline slot indefinitely and, per the Slack gate in notify.mjs,
  // post every morning. That is the exact failure the CHRONIC set was added for.
  const a = dormant({ mirror: { lastWrite: '2026-01-01T00:00:00.000Z' } });
  assert.equal(a[0].severity, 'medium', 'a year dormant is still not a headline');
});

ok('sources without a stamp are untouched, and a bad stamp is ignored', () => {
  assert.equal(dormant({ fashionphile: { status: 'ok' }, trends: {} }).length, 0,
    'no lastWrite means no opinion, not an alert');
  assert.equal(dormant({ mirror: { lastWrite: 'not a date' } }).length, 0,
    'an unparseable stamp must not become NaN days dormant');
  assert.equal(buildAlerts({}, { date: DATE }, []).filter(a => a.type === 'dormant-source').length, 0,
    'a snapshot with no sources at all does not throw');
});

// --- the other half: announcing the day it ends -----------------------------

ok('a stamp moving forward is announced as a recovery', () => {
  const r = upstreamWriteRecoveries(
    { mirror: { lastWrite: '2026-12-15T10:00:00.000Z' } },
    { mirror: { lastWrite: '2026-09-29T19:35:13.208Z' } });
  assert.equal(r.length, 1);
  assert.match(r[0].message, /written to upstream for the first time in 77 days/);
  assert.match(r[0].message, /newest record now 2026-12-15/);
});

ok('the cooldown key carries the new stamp, so the next resumption still reports', () => {
  const [r] = upstreamWriteRecoveries(
    { mirror: { lastWrite: '2026-12-15T10:00:00.000Z' } },
    { mirror: { lastWrite: '2026-09-29T19:35:13.208Z' } });
  assert.equal(r.key, 'written|mirror|2026-12-15T10:00:00.000Z',
    'keyed on the source alone, a second resumption inside the cooldown would be lost');
});

ok('a stamp appearing for the first time is not a recovery', () => {
  // This is the 2026-12-15 case: the field arrived because we started capturing
  // it, not because anybody wrote a record. Announcing it would have claimed a
  // board untouched since September had just come back to life.
  assert.deepEqual(upstreamWriteRecoveries(
    { mirror: { lastWrite: '2026-09-29T19:35:13.208Z' } },
    { mirror: { hunt: [], inventoryPriced: [] } }), []);
});

ok('an unchanged or backwards stamp says nothing', () => {
  const same = '2026-09-29T19:35:13.208Z';
  assert.deepEqual(upstreamWriteRecoveries({ mirror: { lastWrite: same } }, { mirror: { lastWrite: same } }), [],
    'still frozen');
  assert.deepEqual(upstreamWriteRecoveries(
    { mirror: { lastWrite: '2026-08-01T00:00:00.000Z' } },
    { mirror: { lastWrite: '2026-09-29T19:35:13.208Z' } }), [],
    'a record being deleted upstream moves the newest stamp backwards; that is not a recovery');
});

ok('missing snapshots on either side do not throw', () => {
  assert.deepEqual(upstreamWriteRecoveries(undefined, undefined), []);
  assert.deepEqual(upstreamWriteRecoveries({ mirror: { lastWrite: '2026-12-15T00:00:00.000Z' } }, undefined), [],
    'no previous snapshot means nothing to compare, not a recovery');
});

console.log(`[test] dormancy: upstream write stamp drives the alert and the recovery, `
  + `never a high slot, a first stamp is not news (${n} checks)`);
