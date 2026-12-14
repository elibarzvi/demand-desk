// Covers the systemic-collapse guard in scripts/derive.mjs, which had no tests
// and on 2026-12-14 published "Median days to sell rose across 12 of 11 brands
// at once" - a breadth count larger than the panel it was counted from.
import assert from 'node:assert/strict';
import { buildAlerts } from '../scripts/derive.mjs';

const DATE = '2026-12-14';
let n = 0;
const ok = (name, fn) => { fn(); n++; };

// A series definition shaped the way buildSeries emits one: `brands` maps a
// brand to its daily points, and only the last day can raise an alert.
const brandsOf = (names, { last, baseline }) => Object.fromEntries(names.map(b => [b,
  // 40 days of flat baseline then today's value, which is enough history to clear
  // both minN and the z-score's own minimum sample size.
  [...Array(40)].map((_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, '0')}`, value: baseline }))
    .concat([{ date: DATE, value: last }])
]));

const ELEVEN = ['Hermès', 'Chanel', 'Louis Vuitton', 'Dior', 'Cartier', 'Prada',
  'Bottega Veneta', 'Celine', 'Goyard', 'The Row', 'Rolex'];

// A move big enough to trip the breakout, the streak and the weekly move at once,
// which is what makes one brand contribute three alerts to the same series.
const series = (names) => ({
  'fp.daysToSell': { label: 'Median days to sell', alert: true, brands: brandsOf(names, { baseline: 40, last: 90 }) }
});

ok('breadth never exceeds the number of brands in the series', () => {
  const alerts = buildAlerts(series(ELEVEN), { date: DATE }, []);
  const sys = alerts.filter(a => a.type === 'systemic');
  assert.equal(sys.length, 1, 'the panel-wide move collapses to one alert');
  assert.equal(sys[0].of, 11);
  assert.ok(sys[0].affected <= sys[0].of,
    `affected ${sys[0].affected} must not exceed of ${sys[0].of}`);
  assert.equal(sys[0].affected, 11, 'all eleven brands moved, so all eleven are counted');
  assert.match(sys[0].message, /across 11 of 11 brands at once/);
});

ok('the message and the stored count agree', () => {
  const sys = buildAlerts(series(ELEVEN), { date: DATE }, []).find(a => a.type === 'systemic');
  assert.match(sys.message, new RegExp(`across ${sys.affected} of ${sys.of} brands`));
  assert.match(sys.message, new RegExp(`rather than ${sys.affected} separate market events`));
});

ok('a minority of brands does not collapse, however many alerts they raise', () => {
  // Four of eleven brands move. Each raises a breakout, a streak and a weekly
  // move, so twelve alerts: counting alerts would clear the seven-brand
  // threshold and claim a panel-wide event from four brands.
  const moved = ELEVEN.slice(0, 4), still = ELEVEN.slice(4);
  const defs = {
    'fp.daysToSell': {
      label: 'Median days to sell', alert: true,
      brands: { ...brandsOf(moved, { baseline: 40, last: 90 }), ...brandsOf(still, { baseline: 40, last: 40 }) }
    }
  };
  const alerts = buildAlerts(defs, { date: DATE }, []);
  // Before the fix this collapsed and announced "8 of 11 brands at once", which
  // both overstated the breadth and swallowed the four real alerts.
  assert.equal(alerts.filter(a => a.type === 'systemic').length, 0, 'four of eleven is not systemic');
  const survivors = alerts.filter(a => a.brand);
  assert.equal(survivors.length, 4, 'one surviving alert per moved brand');
  assert.deepEqual(survivors.map(a => a.brand).sort(), moved.slice().sort());
});

ok('collapsing absorbs every alert of a counted brand, not just one', () => {
  const alerts = buildAlerts(series(ELEVEN), { date: DATE }, []);
  assert.equal(alerts.filter(a => a.series === 'fp.daysToSell' && a.brand).length, 0,
    'no per-brand alert survives a collapse, or the wall of lines comes back');
});

console.log(`[test] derive: systemic breadth counted per brand, false collapse and absorption passed (${n} checks)`);
