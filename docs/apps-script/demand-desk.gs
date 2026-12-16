/**
 * Demand Desk scheduler, run from Google Apps Script.
 *
 * Why this exists: GitHub's own cron is best-effort. Measured over 96 hours to
 * 2026-09-22, an hourly schedule on this repository actually fired every 3.3
 * hours on average, with a worst gap of 7h49m, roughly 7.5 runs a day instead of
 * 24. That leaves blind spots most of a working day long, and grails sell in
 * hours, so the watch needs a scheduler that keeps its word. Apps Script triggers
 * are reliable, free, and run inside Google rather than on your machine, so
 * nothing here depends on your computer being awake.
 *
 * Since 2026-12-15 the same trigger also drives the daily capture, once per UTC
 * day. The capture's own three cron slots were measured over the 59 days to that
 * date: median 3h41m late, p90 6h28m, worst 9h52m, with only 13% landing within an
 * hour of their slot. On 2026-12-14 the 14:17 and 21:17 slots were both dropped
 * outright and the capture sat 19 hours stale. No day has actually been lost in
 * 133 days, because three slots is enough redundancy that one of them usually
 * lands, but the day's statistics should not rest on which of three coin flips
 * comes up. Two of those slots were dropped on 2026-12-16, once a dispatched
 * capture had run unattended; one stays at 21:17 UTC as a floor in case this
 * script stops, which is the only thing that would notice if it did.
 *
 * It also has a second job later: reading The RealReal and Grailed alert emails.
 * Doing that here rather than in GitHub Actions means your mail credential never
 * leaves Google. GitHub only ever receives listings, and the token stored here can
 * do nothing except talk to this one repository.
 *
 * SETUP
 *  1. script.google.com, New project, paste this file in.
 *  2. Project Settings, Script Properties, add:
 *       GITHUB_TOKEN   a fine-grained personal access token limited to the
 *                      demand-desk repository, with Contents: read and write.
 *                      github.com/settings/personal-access-tokens/new
 *  3. Run installTriggers once and approve the permissions prompt.
 *  4. Check Executions after an hour to confirm it is firing.
 *
 * UPDATING AN EXISTING INSTALL
 *  Paste this file over the old one and save. That is the whole change: the
 *  trigger installed in September calls runWatch, which still exists and now
 *  delegates to tick, so there is nothing to reinstall and the hourly cadence is
 *  not reset. The token needs no new permission either, because dispatching a
 *  second event type uses the same Contents: write it already has. To confirm the
 *  new half without waiting for 08:00 UTC, run captureNow by hand.
 *
 * Verified live on 2026-09-22. Three consecutive dispatches landed at 21:56:56,
 * 22:56:56 and 23:56:56 UTC, so the hourly cadence anchors to the install time
 * and holds to the second. Note that the first automatic fire is one full hour
 * after installTriggers rather than at some random minute inside that hour.
 *
 * Never paste the token into this file. Script Properties keeps it out of the
 * code, out of version control, and out of any copy of this script you share.
 */

var REPO = 'elibarzvi/demand-desk';
var DISPATCH_EVENT = 'watch-now';
var CAPTURE_EVENT = 'capture-now';

// The hour, in UTC, at or after which the day's capture is dispatched. Read as a
// floor rather than an appointment: see maybeDispatchCapture for why.
var CAPTURE_HOUR_UTC = 8;
var CAPTURE_DATE_PROP = 'LAST_CAPTURE_DATE';

/** Run once, by hand, to install the schedule. Safe to run again; it replaces. */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('tick').timeBased().everyHours(1).create();
  Logger.log('Hourly trigger installed. Check Executions to confirm it fires.');
}

/**
 * The hourly trigger's entry point: the watch every hour, the capture once a day.
 *
 * Both dispatches are attempted even when the first one fails, because they are
 * independent jobs and a GitHub hiccup on the watch is no reason to also skip the
 * day's statistics. The error is kept and rethrown so the failure still shows red
 * in Executions rather than passing silently.
 */
function tick() {
  var err = null;
  try { dispatch(DISPATCH_EVENT); } catch (e) { err = e; }
  try { maybeDispatchCapture(); } catch (e) { if (!err) err = e; }
  if (err) throw err;
}

/**
 * Kept because the trigger installed in September points at this name. Renaming
 * the function without this would leave that trigger calling a function that no
 * longer exists, which Apps Script reports only as a failed execution in a log
 * nobody reads daily. New installs get 'tick'; the old trigger arrives here.
 */
function runWatch() { tick(); }

/**
 * Dispatch the daily capture, at most once per UTC day.
 *
 * Deliberately "hour >= 8" and not "hour === 8". The hourly trigger currently
 * lands at :56, so an exact-hour test sits about three minutes from the boundary:
 * one execution drifting past the hour would skip the day's capture entirely.
 * Gating on the stored date instead means a missed 08:56 is picked up at 09:56,
 * and the capture still fires exactly once.
 *
 * The date is stored only after GitHub accepts the dispatch, so a rejected call is
 * retried an hour later rather than marking the day done.
 */
function maybeDispatchCapture() {
  var props = PropertiesService.getScriptProperties();
  var today = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  if (props.getProperty(CAPTURE_DATE_PROP) === today) return;
  if (new Date().getUTCHours() < CAPTURE_HOUR_UTC) return;
  dispatch(CAPTURE_EVENT);
  props.setProperty(CAPTURE_DATE_PROP, today);
  Logger.log('capture dispatched for ' + today);
}

/** Ask GitHub to run a workflow now. Throws unless GitHub accepts the dispatch. */
function dispatch(eventType) {
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) throw new Error('GITHUB_TOKEN is not set in Script Properties');

  var res = UrlFetchApp.fetch('https://api.github.com/repos/' + REPO + '/dispatches', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
    payload: JSON.stringify({ event_type: eventType }),
    muteHttpExceptions: true
  });

  var code = res.getResponseCode();
  // GitHub answers 204 with no body when the dispatch is accepted.
  if (code === 204) { Logger.log(eventType + ' dispatched'); return; }
  throw new Error('dispatch failed: HTTP ' + code + ' ' + res.getContentText().slice(0, 200));
}

/** Check the wiring without waiting an hour. Run this by hand after setup. */
function testNow() {
  dispatch(DISPATCH_EVENT);
  Logger.log('If that logged "watch-now dispatched", check the repository Actions tab for a Grail watch run.');
}

/**
 * Dispatch a capture right now, ignoring the once-a-day gate and the hour.
 * For testing the wiring, and for the mornings when GitHub's cron has dropped
 * every slot and you want the day's snapshot without waiting.
 */
function captureNow() {
  dispatch(CAPTURE_EVENT);
  PropertiesService.getScriptProperties()
    .setProperty(CAPTURE_DATE_PROP, Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd'));
  Logger.log('Check the repository Actions tab for a Daily capture run.');
}
