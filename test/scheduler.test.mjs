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
// `YYYY-MM-DDTHH|event-type`, or the Slack post when it holds 'slack'. `startDate`
// seeds the once-a-day capture marker and `startAlert` the heartbeat's.
//
// The fake dashboard defaults to reporting the clock's own date, so every test
// that is not about the heartbeat sees a healthy site and stays silent.
function run(hours, {
  failAt = new Set(), startDate = null, startAlert = null,
  siteDates = null, siteStatus = 200, siteBody = null, siteThrow = false,
  webhook = true
} = {}) {
  const store = {};
  if (startDate) store.LAST_CAPTURE_DATE = startDate;
  if (startAlert) store.LAST_HEARTBEAT_ALERT = startAlert;
  const sent = [], posts = [];
  let clock = Date.UTC(2026, 11, 15, 0, 56, 0);
  const today = () => new Date(clock).toISOString().slice(0, 10);
  const HOOK = 'https://hooks.slack.test/x';
  const env = {
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => {
        if (k === 'GITHUB_TOKEN') return 'tok';
        if (k === 'SLACK_WEBHOOK_URL') return webhook ? HOOK : null;
        return store[k] ?? null;
      },
      setProperty: (k, v) => { store[k] = v; },
      deleteProperty: k => { delete store[k]; }
    })},
    Utilities: { formatDate: d => new Date(d).toISOString().slice(0, 10) },
    Logger: { log: () => {} },
    UrlFetchApp: { fetch: (url, opt) => {
      if (url === 'https://elibarzvi.github.io/demand-desk/data/index.json') {
        if (siteThrow) throw new Error('dns');
        const body = siteBody != null ? siteBody : JSON.stringify({ dates: siteDates ?? [today()] });
        return { getResponseCode: () => siteStatus, getContentText: () => body };
      }
      if (url === HOOK) {
        const ok = !failAt.has('slack');
        if (ok) posts.push(JSON.parse(opt.payload).text);
        return { getResponseCode: () => (ok ? 200 : 500), getContentText: () => 'rejected' };
      }
      assert.equal(url, 'https://api.github.com/repos/elibarzvi/demand-desk/dispatches');
      const type = JSON.parse(opt.payload).event_type;
      const rejected = failAt.has(`${new Date(clock).toISOString().slice(0, 13)}|${type}`);
      if (!rejected) sent.push({ at: new Date(clock).toISOString().slice(0, 16), type });
      return { getResponseCode: () => (rejected ? 500 : 204), getContentText: () => 'rejected' };
    }},
    Date: class extends Date { constructor(...a) { super(...(a.length ? a : [clock])); } static now() { return clock; } }
  };
  const load = new Function(...Object.keys(env), `${src}\n;return { tick, runWatch, captureNow, heartbeatNow, heartbeatTestPost };`);
  const api = load(...Object.values(env));
  for (const h of hours) {
    clock = Date.UTC(2026, 11, 15 + Math.floor(h / 24), h % 24, 56, 0);
    // A thrown error reaches the Apps Script Executions log and the next hour's
    // trigger still fires, so a throw must not end the loop.
    try { api.tick(); } catch { /* reported in Executions, not fatal to the schedule */ }
  }
  return { sent, posts, store, api };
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

// ---- heartbeat -------------------------------------------------------------
// The only check in this project that can notice the project has stopped. Its
// failure mode is silence, so every branch is pinned here rather than trusted.

// A healthy dashboard says nothing, which is the state it is in almost every day.
{
  assert.deepEqual(run([...Array(24).keys()]).posts, [],
    'a dashboard captured up to today must never post');
}

// One day behind is normal for the first nine hours of any day: the dispatch has
// not happened yet. Alerting here would fire every single morning.
{
  assert.deepEqual(run([0, 4, 7], { siteDates: ['2026-12-14'] }).posts, [],
    'one day behind is the normal overnight state, not a fault');
}

// Two days behind is not normal at any hour. Exactly one alert, carrying both
// dates and the gap, because a heartbeat with no numbers in it cannot be acted on.
{
  const { posts, store } = run([0], { siteDates: ['2026-12-13'] });
  assert.equal(posts.length, 1, `two days behind should alert once, got ${posts.length}`);
  assert.match(posts[0], /NOT CAPTURING/, 'the alert should say what is wrong up front');
  assert.match(posts[0], /2026-12-13/, 'and name the newest snapshot it can see');
  assert.match(posts[0], /2026-12-15/, 'and name the date it compared against');
  assert.match(posts[0], /2 days behind/, 'and state the gap');
  assert.equal(store.LAST_HEARTBEAT_ALERT, '2026-12-15', 'and record the day it alerted');
}

// Still broken an hour later: no second alert. Once a morning, not once an hour.
{
  assert.equal(run([0, 1, 2, 3], { siteDates: ['2026-12-13'] }).posts.length, 1,
    'a continuing outage must report once a day, not once an hour');
}

// Still broken tomorrow: it speaks again. The marker is a date, not a done flag,
// which is the same mistake the capture gate was written to avoid.
{
  assert.equal(run([0, 24], { siteDates: ['2026-12-13'] }).posts.length, 2,
    'a second day of outage deserves a second alert');
}

// An unreachable or unreadable dashboard is not evidence that the capture stopped.
{
  assert.deepEqual(run([0], { siteDates: ['2026-12-13'], siteStatus: 503 }).posts, [],
    'a Pages outage must not be reported as a stopped capture');
  assert.deepEqual(run([0], { siteBody: 'not json' }).posts, [],
    'an unparseable index must not be reported as a stopped capture');
  assert.deepEqual(run([0], { siteBody: '{"dates":[]}' }).posts, [],
    'an empty index must not be reported as a stopped capture');
}

// A Slack post that fails must not be recorded as an alert that happened, or the
// outage would be reported to nobody and then suppressed for the rest of the day.
{
  const { posts, store } = run([0], { siteDates: ['2026-12-13'], failAt: new Set(['slack']) });
  assert.deepEqual(posts, [], 'the post was made to fail');
  assert.equal(store.LAST_HEARTBEAT_ALERT, undefined,
    'a failed post must leave the day unmarked so the next hour retries');
}

// No webhook configured: detected, not reported, and still not marked. This is the
// state a fresh install is in until SLACK_WEBHOOK_URL is added.
{
  const { posts, store } = run([0], { siteDates: ['2026-12-13'], webhook: false });
  assert.deepEqual(posts, [], 'without a webhook there is nothing to post through');
  assert.equal(store.LAST_HEARTBEAT_ALERT, undefined,
    'and the day must stay unmarked, so adding the webhook later still alerts');
}

// Recovery: one line when it comes back, and the marker cleared so the next
// outage is announced rather than swallowed.
{
  const { posts, store } = run([0], { startAlert: '2026-12-14' });
  assert.equal(posts.length, 1, 'coming back deserves exactly one line');
  assert.match(posts[0], /^RECOVERED: Demand Desk is capturing again/, 'and should read as a recovery');
  assert.equal(store.LAST_HEARTBEAT_ALERT, undefined, 'and must clear the outstanding alert');
}

// No recovery when none was owed: a healthy dashboard with no alert outstanding
// is the ordinary case and must stay silent.
{
  assert.deepEqual(run([0]).posts, [], 'a recovery is only owed after an alert');
}

// The newest date is the maximum, not the last element. The file happens to be
// sorted today; the heartbeat should not be what breaks if that ever changes.
{
  // The gap between the two readings has to straddle the threshold, or the test
  // passes whichever way the code picks: 12-12 as the newest is three days behind
  // and would alert, while the real newest, 12-15, is today.
  assert.deepEqual(run([0], { siteDates: ['2026-12-15', '2026-12-12'] }).posts, [],
    'an unsorted index must still be read by its newest date');
}

// The heartbeat reports on the other two jobs. It must never be why one of them
// did not run, even when its own fetch throws outright.
{
  const { sent } = run([8], { siteThrow: true });
  assert.equal(of(sent, 'watch-now').length, 1, 'a broken heartbeat must not stop the watch');
  assert.equal(of(sent, 'capture-now').length, 1, 'nor the capture');
}

// heartbeatNow is the only way to find out the heartbeat works before the day it
// is needed, so it has to survive being called by hand.
{
  const { api } = run([]);
  assert.equal(typeof api.heartbeatNow, 'function', 'heartbeatNow must exist to be run by hand');
  api.heartbeatNow();
}

// heartbeatTestPost proves the half heartbeatNow cannot: that a message actually
// arrives. It carries the real reading, so one post exercises both the dashboard
// read and the Slack write.
{
  const { api, posts } = run([]);
  api.heartbeatTestPost();
  assert.equal(posts.length, 1, 'the test post should send exactly one message');
  assert.match(posts[0], /^TEST, no action needed/, 'and must read as a test, not as an outage');
  assert.match(posts[0], /2026-12-15/, 'and carry the date it actually read');
  assert.match(posts[0], /0 day\(s\) behind/, 'and the gap it computed from it');
}

// The test post must not write the alert marker. Doing so would suppress a real
// alert for the rest of the day: a test of the plumbing disabling the plumbing.
{
  const { api, store } = run([]);
  api.heartbeatTestPost();
  assert.equal(store.LAST_HEARTBEAT_ALERT, undefined,
    'a test post must not claim the day as alerted');
}

// Nor clear one that is outstanding, which would swallow the recovery that was
// owed and leave the outage unreported as resolved.
{
  const { api, store, posts } = run([], { startAlert: '2026-12-14' });
  api.heartbeatTestPost();
  assert.equal(store.LAST_HEARTBEAT_ALERT, '2026-12-14',
    'a test post must leave an outstanding alert alone');
  assert.equal(posts.length, 1, 'and send only its own message, not a recovery');
}

// An unreadable dashboard still posts, and says so. The point of the test is the
// delivery path, which is worth confirming even when the read half is down.
{
  const { api, posts } = run([], { siteStatus: 503 });
  api.heartbeatTestPost();
  assert.equal(posts.length, 1, 'the delivery path is still worth testing');
  assert.match(posts[0], /could NOT read the dashboard/, 'and the message should admit it');
}

// No webhook: nothing is posted and nothing throws, so the function is safe to
// run as the first thing after setup, which is exactly when it will be run.
{
  const { api, posts } = run([], { webhook: false });
  api.heartbeatTestPost();
  assert.deepEqual(posts, [], 'without a webhook there is nothing to post through');
}

console.log('[test] scheduler: capture dispatched once per UTC day, 08:00 floor, retried when rejected, '
  + 'independent of the watch; heartbeat alerts once a day above one day behind, stays silent on a '
  + 'transport failure, and never blocks a dispatch, and a forced test post never touches the alert marker (52 checks)');
