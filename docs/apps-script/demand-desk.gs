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
 * Since 2026-12-24 it also carries the heartbeat. Nothing inside the repository
 * can report that captures have stopped, because a capture is what runs derive and
 * notify: when captures stop, so do the alerts that would have said so, and the
 * failure shows up only as a dashboard quietly going stale. A cron cannot report
 * that cron is broken either. The check has to sit outside GitHub Actions, and this
 * script is the only thing that already does, so it reads the deployed dashboard
 * once an hour and says something if the newest capture is more than a day old.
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
 *       SLACK_WEBHOOK_URL   the same incoming webhook the capture already posts
 *                      through, so a heartbeat alert arrives from the app rather
 *                      than from you. Get it from the Slack app that owns it,
 *                      api.slack.com/apps, under Features, Incoming Webhooks,
 *                      and copy the URL for the alerts channel. Not from the
 *                      GitHub secret of the same name: Actions secrets are
 *                      write-only and cannot be read back, which is the point of
 *                      them. Paste it into Script Properties directly; it never
 *                      needs to pass through a chat window. Without it the
 *                      heartbeat can detect a stopped capture but has no way to
 *                      tell you, so it only logs.
 *  3. Run installTriggers once and approve the permissions prompt.
 *  4. Check Executions after an hour to confirm it is firing.
 *  5. Run heartbeatNow by hand once. It reports what it can see and whether the
 *     webhook is configured, which is the only way to find out before the day you
 *     actually need it.
 *  6. Run heartbeatTestPost once too. heartbeatNow proves the property is set;
 *     this proves a message actually arrives, which is the half you cannot see
 *     from the Executions log. It is clearly labelled as a test and leaves no
 *     state behind, so it is safe to run whenever you want reassurance.
 *
 * UPDATING AN EXISTING INSTALL
 *  Paste this file over the old one and save. That is the whole change: the
 *  trigger installed in September calls runWatch, which still exists and now
 *  delegates to tick, so there is nothing to reinstall and the hourly cadence is
 *  not reset. The token needs no new permission either, because dispatching a
 *  second event type uses the same Contents: write it already has. To confirm the
 *  new half without waiting for 08:00 UTC, run captureNow by hand.
 *
 *  The 2026-12-24 heartbeat needs one new Script Property, SLACK_WEBHOOK_URL, and
 *  no new token permission: it reads the public dashboard, not the API. Until that
 *  property is set the heartbeat runs and logs but cannot notify, so set it and
 *  then run heartbeatNow to confirm the whole path works.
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

// The deployed dashboard's own index of captured dates, about 2KB.
//
// Deliberately the deployed site and not the GitHub API. The question worth asking
// is "is the thing Eli looks at standing still", and the site answers it one layer
// further out: it catches a capture that stopped AND a capture that still runs
// while the Pages deploy fails, which reading the repository would miss. It also
// needs no token, so a heartbeat outage cannot be caused by the credential whose
// health it is partly there to report on.
var SITE_INDEX_URL = 'https://elibarzvi.github.io/demand-desk/data/index.json';

// How many days behind the dashboard may fall before this says something. One, not
// zero: for the first nine hours of every UTC day today's snapshot legitimately
// does not exist yet, because the dispatch lands at 08:56, so alerting on "today is
// missing" would fire every single morning. Yesterday missing as well is not
// normal at any hour of any day.
var HEARTBEAT_MAX_DAYS_BEHIND = 1;
var HEARTBEAT_ALERT_PROP = 'LAST_HEARTBEAT_ALERT';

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
  // Last, and guarded like the others. The heartbeat only reports on the other
  // two; it must never be the reason one of them did not run.
  try { maybeHeartbeat(); } catch (e) { if (!err) err = e; }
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

/**
 * Say something if the dashboard has stopped moving. At most once per UTC day.
 *
 * The suppression is keyed on the date the alert was sent rather than on a boolean,
 * so a capture that stays broken reports once a morning instead of once an hour,
 * and the property doubles as the record of whether a recovery is still owed.
 *
 * Three deliberate silences:
 *  - An unreachable or unparseable dashboard says nothing. A Pages outage or a
 *    network blip is not evidence that the capture stopped, and a heartbeat that
 *    cries wolf at its own transport is worse than none.
 *  - A dashboard one day behind says nothing: see HEARTBEAT_MAX_DAYS_BEHIND.
 *  - A failed Slack post leaves the marker unset, so the next hour tries again
 *    rather than recording an alert that nobody ever received.
 */
function maybeHeartbeat() {
  var props = PropertiesService.getScriptProperties();
  var today = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  var latest = latestCapturedDate();
  if (!latest) return;

  var behind = daysBetween(latest, today);
  var alerted = props.getProperty(HEARTBEAT_ALERT_PROP);

  if (behind > HEARTBEAT_MAX_DAYS_BEHIND) {
    if (alerted === today) return;
    var sent = postSlack('DEMAND DESK IS NOT CAPTURING: the newest snapshot is '
      + latest + ' and today is ' + today + ', so the dashboard is ' + behind
      + ' days behind. Both the 08:56 UTC dispatch and the 21:17 UTC cron have'
      + ' failed to produce one. Check the repository Actions tab, and this'
      + ' script Executions log. https://elibarzvi.github.io/demand-desk/');
    if (sent) props.setProperty(HEARTBEAT_ALERT_PROP, today);
    return;
  }

  // Fresh again, and an alert is outstanding. Worth one line: the thing you were
  // told about is fixed, and nobody had to go and check by hand.
  if (alerted) {
    if (postSlack('RECOVERED: Demand Desk is capturing again. Newest snapshot is '
      + latest + '.')) props.deleteProperty(HEARTBEAT_ALERT_PROP);
  }
}

/**
 * The newest date the deployed dashboard knows about, or null if it cannot be
 * read. Takes the maximum rather than the last element: the file happens to be
 * sorted, but a heartbeat should not be the thing that breaks if that changes.
 */
function latestCapturedDate() {
  var res = UrlFetchApp.fetch(SITE_INDEX_URL, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    Logger.log('heartbeat: dashboard index HTTP ' + res.getResponseCode());
    return null;
  }
  var dates;
  try { dates = JSON.parse(res.getContentText()).dates; } catch (e) {
    Logger.log('heartbeat: dashboard index did not parse: ' + e.message);
    return null;
  }
  if (!dates || !dates.length) { Logger.log('heartbeat: dashboard index has no dates'); return null; }
  var newest = dates[0];
  for (var i = 1; i < dates.length; i++) if (dates[i] > newest) newest = dates[i];
  return newest;
}

/** Whole days from one yyyy-MM-dd to another, both read as UTC midnight. */
function daysBetween(fromDate, toDate) {
  return Math.round((new Date(toDate + 'T00:00:00Z').getTime()
    - new Date(fromDate + 'T00:00:00Z').getTime()) / 86400000);
}

/**
 * Post one line to the project's Slack webhook. Returns whether Slack took it.
 *
 * The webhook, not the Slack connector: a connector authenticates as Eli, so
 * everything it sends arrives as a DM from his own account to himself, which is
 * exactly what he asked these alerts not to be. An incoming webhook posts under
 * the app's own name, and it is the same one the capture already uses, so a
 * heartbeat lands in the same channel as everything else.
 */
function postSlack(text) {
  var hook = PropertiesService.getScriptProperties().getProperty('SLACK_WEBHOOK_URL');
  if (!hook) { Logger.log('heartbeat: SLACK_WEBHOOK_URL is not set, cannot notify: ' + text); return false; }
  var res = UrlFetchApp.fetch(hook, {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ text: text }), muteHttpExceptions: true
  });
  if (res.getResponseCode() === 200) { Logger.log('heartbeat: posted'); return true; }
  Logger.log('heartbeat: Slack rejected the post: HTTP ' + res.getResponseCode());
  return false;
}

/**
 * Force one heartbeat message into Slack, to prove the delivery path works.
 *
 * Manual only, never called from tick. heartbeatNow tells you whether the webhook
 * is configured; this tells you whether a message actually arrives, which is not
 * the same thing and is the half you cannot confirm from the Executions log.
 *
 * Carries the real reading rather than dummy text, so one message proves both
 * halves of the chain at once: that the dashboard could be read, and that Slack
 * took the post. Marked plainly as a test, because a line about captures having
 * stopped is alarming to anybody else who sees the channel.
 *
 * Deliberately does not touch LAST_HEARTBEAT_ALERT. Writing it would suppress a
 * genuine alert for the rest of the day, and clearing it would swallow a recovery
 * that was owed, so a test of the plumbing would quietly disable the thing being
 * tested.
 */
function heartbeatTestPost() {
  var latest = latestCapturedDate();
  var today = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  var reading = latest
    ? 'the newest capture is ' + latest + ', ' + daysBetween(latest, today)
      + ' day(s) behind ' + today + ', and it alerts above ' + HEARTBEAT_MAX_DAYS_BEHIND
    : 'it could NOT read the dashboard just now, which it treats as unknown rather than as a fault';
  var ok = postSlack('TEST, no action needed: the Demand Desk heartbeat can reach this channel. Right now '
    + reading + '.');
  Logger.log(ok ? 'Posted. Check the channel; if the line is there, the whole path works.'
    : 'Nothing was posted. Fix what the line above says, then run this again.');
}

/**
 * Check the heartbeat by hand. Reports what it can see and whether it could
 * actually tell you, which is worth knowing before the morning it matters.
 */
function heartbeatNow() {
  var latest = latestCapturedDate();
  var today = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  var hook = PropertiesService.getScriptProperties().getProperty('SLACK_WEBHOOK_URL');
  Logger.log('newest capture on the dashboard: ' + (latest || 'could not read it'));
  if (latest) Logger.log('that is ' + daysBetween(latest, today) + ' day(s) behind ' + today
    + '; this alerts above ' + HEARTBEAT_MAX_DAYS_BEHIND);
  Logger.log(hook ? 'SLACK_WEBHOOK_URL is set, so an alert can be delivered'
    : 'SLACK_WEBHOOK_URL is NOT set: a stopped capture would be detected and not reported');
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
