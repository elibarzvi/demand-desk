// The Apps Script scheduler is the only logic in this project that runs somewhere
// CI cannot reach: it lives in Google, not in a GitHub runner, so a mistake in it
// surfaces as a capture that quietly never fired. The file is plain ES5 with no
// imports, so it can be loaded here as source, given fake Apps Script globals and
// a fake clock, and driven an hour at a time. That makes the logic under test the
// shipped logic rather than a copy of it that can drift.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)),
  '..', 'docs', 'apps-script', 'demand-desk.gs');
const src = fs.readFileSync(SRC, 'utf8');

// Drives `hours` consecutive hourly ticks from 2026-12-15T00:56Z, the minute the
// live trigger actually lands on. `failAt` makes GitHub reject one dispatch, keyed
// `YYYY-MM-DDTHH|event-type`. `startDate` seeds the once-a-day marker.
function run(hours, { failAt = new Set(), startDate = null } = {}) {
  const store = startDate ? { LAST_CAPTURE_DATE: startDate } : {};
  const sent = [];
  let clock = Date.UTC(2026, 11, 15, 0, 56, 0);
  const env = {
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => (k === 'GITHUB_TOKEN' ? 'tok' : (store[k] ?? null)),
      setProperty: (k, v) => { store[k] = v; }
    })},
    Utilities: { formatDate: d => new Date(d).toISOString().slice(0, 10) },
    Logger: { log: () => {} },
    UrlFetchApp: { fetch: (url, opt) => {
      assert.equal(url, 'https://api.github.com/repos/elibarzvi/demand-desk/dispatches');
      const type = JSON.parse(opt.payload).event_type;
      const rejected = failAt.has(`${new Date(clock).toISOString().slice(0, 13)}|${type}`);
      if (!rejected) sent.push({ at: new Date(clock).toISOString().slice(0, 16), type });
      return { getResponseCode: () => (rejected ? 500 : 204), getContentText: () => 'rejected' };
    }},
    Date: class extends Date { constructor(...a) { super(...(a.length ? a : [clock])); } static now() { return clock; } }
  };
  const load = new Function(...Object.keys(env), `${src}\n;return { tick, runWatch, captureNow };`);
  const api = load(...Object.values(env));
  for (const h of hours) {
    clock = Date.UTC(2026, 11, 15 + Math.floor(h / 24), h % 24, 56, 0);
    // A thrown error reaches the Apps Script Executions log and the next hour's
    // trigger still fires, so a throw must not end the loop.
    try { api.tick(); } catch { /* reported in Executions, not fatal to the schedule */ }
  }
  return { sent, store, api };
}

const of = (sent, type) => sent.filter(s => s.type === type);

// A full day: the watch every hour, the capture exactly once.
{
  const { sent } = run([...Array(24).keys()]);
  assert.equal(of(sent, 'watch-now').length, 24, 'the watch should fire every hour');
  const cap = of(sent, 'capture-now');
  assert.equal(cap.length, 1, `the capture should fire once a day, got ${cap.length}`);
  assert.equal(cap[0].at, '2026-12-15T08:56', `capture should land at 08:56, got ${cap[0].at}`);
}

// Two days is two captures, not one. The marker is a date, not a done flag.
{
  const cap = of(run([...Array(48).keys()]).sent, 'capture-now');
  assert.deepEqual(cap.map(c => c.at), ['2026-12-15T08:56', '2026-12-16T08:56'],
    'one capture per UTC day');
}

// Nothing before the 08:00 UTC floor.
{
  assert.equal(of(run([0, 1, 2, 3, 4, 5, 6, 7]).sent, 'capture-now').length, 0,
    'no capture before the 08:00 UTC floor');
}

// A rejected dispatch is retried next hour rather than marking the day done. This
// is why the hour is a floor and not an equality test: with `=== 8`, a rejection
// at 08:56 would lose the whole day.
{
  const cap = of(run([8, 9, 10], { failAt: new Set(['2026-12-15T08|capture-now']) }).sent, 'capture-now');
  assert.equal(cap.length, 1, `a rejected dispatch should be retried once, got ${cap.length}`);
  assert.equal(cap[0].at, '2026-12-15T09:56', `the retry should land at 09:56, got ${cap[0].at}`);
}

// The two dispatches are independent jobs. A GitHub hiccup on the watch is no
// reason to also skip the day's statistics.
{
  const { sent } = run([8], { failAt: new Set(['2026-12-15T08|watch-now']) });
  assert.equal(of(sent, 'watch-now').length, 0, 'the watch was made to fail');
  assert.equal(of(sent, 'capture-now').length, 1, 'the capture should still go out');
}

// Installed mid-afternoon: that day is still captured, on the first tick, once.
{
  const cap = of(run([14, 15, 16]).sent, 'capture-now');
  assert.equal(cap.length, 1, 'a late start captures that day too');
  assert.equal(cap[0].at, '2026-12-15T14:56', 'and does it immediately, not at 08:56 tomorrow');
}

// Already dispatched today: no second capture, and the watch is untouched by the gate.
{
  const { sent } = run([8, 9], { startDate: '2026-12-15' });
  assert.equal(of(sent, 'capture-now').length, 0, 'today was already captured');
  assert.equal(of(sent, 'watch-now').length, 2, 'the watch stays hourly regardless');
}

// The trigger installed in September points at runWatch. If that name ever stops
// reaching the dispatch, the live schedule dies silently.
{
  const { api, sent } = run([]);
  assert.equal(typeof api.runWatch, 'function', 'runWatch must survive for the installed trigger');
  api.runWatch();
  assert.equal(of(sent, 'watch-now').length, 1, 'runWatch must still dispatch the watch');
}

// captureNow is the manual escape hatch for a morning GitHub has dropped entirely.
{
  const { api, sent, store } = run([]);
  api.captureNow();
  assert.equal(of(sent, 'capture-now').length, 1, 'captureNow dispatches immediately');
  assert.equal(store.LAST_CAPTURE_DATE, '2026-12-15',
    'and claims the day, so the hourly tick does not capture again');
}

console.log('[test] scheduler: capture dispatched once per UTC day, 08:00 floor, retried when rejected, '
  + 'independent of the watch (12 checks)');
