// Posts genuinely notable changes to Slack as the "Demand Desk" app.
//
// Delivery deliberately lives here rather than in an agent that reads the data
// later: the pipeline has already decided what is unusual, so the notification is
// mechanical, fires the moment a capture lands, and reads as coming from the
// service rather than from a person's own account.
//
// Silence is a valid, meaningful outcome. This sends nothing on a normal day.
// Requires SLACK_WEBHOOK_URL; without it the script no-ops so local runs and
// forks stay quiet. It never fails the build: a broken notifier must not cost
// the day's capture.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { ROOT, latestSnapshot, previousSnapshot } from '../src/lib/util.mjs';
import { section, context, message, post } from '../src/lib/slack.mjs';

const DERIVED = path.join(ROOT, 'data', 'derived');
// The repo variable SITE_URL points Slack links at the site's current home (the byraph hub's
// Netlify copy once it moves); unset, it stays on GitHub Pages.
const SITE = process.env.SITE_URL || 'https://elibarzvi.github.io/demand-desk/';

// Sources that sit still by design. Mirror is an editorial feed and search volume
// is a monthly figure refreshed weekly, so both would otherwise fire a
// high-severity staleness alert every single day and train the reader to ignore
// the channel. They still matter in one direction: if either starts moving again
// after a freeze, that is real news and is reported as a recovery below.
const CHRONIC = new Set(['mirror', 'search_volume']);

function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

const key = a => `${a.type}|${a.series}|${a.brand ?? ''}`;

// A source whose upstream write stamp has moved since the previous capture.
//
// Separate from the freshness-based recovery above because the two answer
// different questions. Freshness hashes the payload we store, so it moves when we
// add a field to a capture: on 2026-12-15 two new Mirror fields reset a 76-day
// freeze to zero unchanged days without a single record upstream having changed.
// A write stamp only moves when somebody writes a record, which is the thing
// worth announcing. Pure and exported so it can be tested without a filesystem.
export function upstreamWriteRecoveries(sources, prevSources) {
  const out = [];
  for (const [name, src] of Object.entries(sources || {})) {
    const now = src?.lastWrite, before = prevSources?.[name]?.lastWrite;
    // A first-ever stamp is not a recovery: the field arriving is our change, not
    // the source's, and announcing it would have fired on 2026-12-15 for a board
    // nobody had touched since September.
    if (!now || !before || now === before) continue;
    if (!(new Date(now) > new Date(before))) continue;   // never announce a stamp going backwards
    out.push({
      // Keyed on the new stamp rather than on the source alone, so the next
      // resumption after this one is still announced instead of being swallowed
      // by the cooldown that this one set.
      key: `written|${name}|${now}`,
      message: `RECOVERED: "${name}" was written to upstream for the first time in ${daysApart(before, now)} days (newest record now ${now.slice(0, 10)}).`
    });
  }
  return out;
}

// The workflow captures three times a day, and values sitting near a threshold
// cross back and forth between runs. Comparing only against the previous
// alerts.json let the same condition re-announce itself each time, which is how
// the alert channel got three messages for 2026-08-29 alone. A cooldown records
// what has actually been sent and stays quiet on it for a few days.
const COOLDOWN_DAYS = 3;
const SENT_FILE = path.join(ROOT, 'data', 'state', 'notified.json');

function readSent() {
  try { return JSON.parse(fs.readFileSync(SENT_FILE, 'utf8')); } catch { return {}; }
}
function writeSent(map) {
  try {
    fs.mkdirSync(path.dirname(SENT_FILE), { recursive: true });
    fs.writeFileSync(SENT_FILE, JSON.stringify(map, null, 2) + '\n');
  } catch (e) { console.log('[notify] could not persist cooldown state:', e.message); }
}
const daysApart = (a, b) => Math.abs(Math.round((new Date(b) - new Date(a)) / 86400000));

// A bare model name is ambiguous; prepend the brand unless it already carries it.
const modelLabel = (model, brand) => {
  if (!brand) return model;
  const norm = t => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return norm(model).includes(norm(brand)) ? model : `${brand} ${model}`;
};

function build() {
  const alerts = readJson(path.join(DERIVED, 'alerts.json'), { alerts: [] });
  const latest = latestSnapshot();
  if (!latest) return null;
  const prevSnap = previousSnapshot(latest.date);
  const sent = readSent();
  const sentNow = {};

  const lines = [];

  // 1. Alerts worth surfacing: a breakout has already cleared both significance
  //    and magnitude gates in derive.mjs, so anything left is real. Chronic
  //    staleness is dropped, and the cooldown below keeps an ongoing situation
  //    from being re-announced every morning.
  //
  //    Suppression deliberately keys off what was actually SENT, recorded only
  //    after Slack accepts a post, rather than off whatever sits in the previous
  //    alerts.json. Those are not the same thing: running derive by hand and
  //    committing the result would otherwise mark alerts as announced that no
  //    one ever received, which is exactly what happened on 2026-09-03.
  for (const a of alerts.alerts || []) {
    if (a.type === 'stale-source' && CHRONIC.has(a.series)) continue;
    if (a.type === 'weekly-move' && a.severity === 'low') continue;
    const sentOn = sent[key(a)];
    if (sentOn && daysApart(sentOn, latest.date) < COOLDOWN_DAYS) continue;
    if (a.severity === 'high' || a.type === 'breakout' || a.type === 'stale-source') {
      lines.push(a.message);
      sentNow[key(a)] = latest.date;
    }
  }

  // Everything below pushes through this so it gets a cooldown key. Only alerts
  // from alerts.json were keyed before, which meant recoveries and health lines
  // re-sent on every run while the condition held: "mirror is publishing new data
  // again" went out three times on 2026-09-05, at 07:51, 12:52 and 18:56.
  const emit = (k, message) => {
    const on = sent[k];
    if (on && daysApart(on, latest.date) < COOLDOWN_DAYS) return;
    lines.push(message);
    sentNow[k] = latest.date;
  };

  // 2. Recoveries: a source that had frozen has started changing again.
  const fresh = latest.capture?.freshness || {};
  const prevFresh = prevSnap?.capture?.freshness || {};
  for (const [name, f] of Object.entries(fresh)) {
    const before = prevFresh[name];
    if (before && (before.unchangedDays ?? 0) >= 3 && (f.unchangedDays ?? 0) === 0) {
      emit(`recovered|${name}`, `RECOVERED: "${name}" is publishing new data again after ${before.unchangedDays} static days.`);
    }
  }

  // 2b. The same recovery, read from the upstream write stamp rather than from
  //     our own hash of the payload. The hash moves when we add a field to a
  //     capture, which is how Mirror's 76-day freeze silently reset to zero on
  //     2026-12-15; a stamp only moves when somebody actually writes a record.
  //     This is the one direction CHRONIC leaves open on purpose: a concierge
  //     board that is quiet for a quarter is not news every morning, but the
  //     morning it is touched again is.
  for (const { key: k, message: m } of upstreamWriteRecoveries(latest.sources, prevSnap?.sources)) emit(k, m);

  // 3. Pipeline health. A silently broken capture looks identical to a calm
  //    market from the outside, which is the failure worth catching early.
  const fp = latest.sources?.fashionphile;
  if (fp && (fp.status === 'error' || fp.status === 'partial')) {
    emit(`health|fashionphile|${fp.status}`, `Fashionphile capture is ${fp.status}${fp.segmentErrors ? `: ${fp.segmentErrors.join('; ')}` : ''}.`);
  }
  const prevErrs = new Set((prevSnap?.capture?.errors || []).map(e => e.source));
  for (const e of latest.capture?.errors || []) {
    if (!prevErrs.has(e.source)) emit(`error|${e.source}`, `New capture error from ${e.source}: ${e.error}`);
  }

  const st = latest.sources?.fp_sell_through;

  // 4. First real sell-through. Not an anomaly but a milestone: the day the SKU
  //    diff first has a prior day to compare against is the day this dataset
  //    starts existing, and it is worth saying once, from the app rather than
  //    from a person's own account.
  if (st?.status === 'ok' && prevSnap?.sources?.fp_sell_through?.status === 'baseline') {
    const brands = Object.entries(st.brands || {}).filter(([, v]) => (v.departures ?? 0) > 0);
    const totalSold = brands.reduce((a, [, v]) => a + v.departures, 0);
    const top = brands.sort((a, b) => (b[1].turnoverPct ?? 0) - (a[1].turnoverPct ?? 0)).slice(0, 3)
      .map(([b, v]) => `${b} ${v.departures} sold (${v.turnoverPct}%${v.medianDaysToSell != null ? `, median ${v.medianDaysToSell}d` : ''})`);
    emit('milestone|first-sell-through', `FIRST SELL-THROUGH DATA: ${totalSold} items cleared across ${brands.length} brands. ${top.join('; ')}.`);

    const models = Object.entries(st.byModel || {}).sort((a, b) => b[1].sold - a[1].sold).slice(0, 4);
    if (models.length) emit('milestone|first-sell-through-models', `Top models: ${models.map(([m, v]) => `${modelLabel(m, v.brand)} ${v.sold}${v.medianDaysToSell != null ? ` (${v.medianDaysToSell}d)` : ''}`).join(', ')}.`);
  }

  // 5. Sell-through sanity. These are impossible or implausible readings that
  //    indicate broken state rather than a busy sales day.
  if (st?.status === 'ok') {
    const brands = Object.entries(st.brands || {});
    if (brands.length && brands.every(([, v]) => (v.departures ?? 0) === 0)) {
      emit('sanity|zero-departures', 'Sell-through returned zero departures for every brand while reporting status ok. The SKU diff has probably broken.');
    }
    for (const [b, v] of brands) {
      // Judged on the per-day rate, not the raw figure. A brand whose window is
      // genuinely longer than a day (the crawl could not reach it yesterday)
      // will show a raw turnover well over 10% while its daily rate is normal,
      // and alerting on that is crying wolf about the one thing this check
      // exists to catch. Falls back to the raw figure when no window is known.
      const rate = v.turnoverPctPerDay ?? v.turnoverPct;
      if (rate != null && rate > 10) emit(`sanity|turnover|${b}`, `${b} turnover of ${rate}% per day is implausible and suggests a data problem.${v.windowHours ? ` (${v.windowHours}h window)` : ''}`);
      if (v.departures != null && v.live != null && v.departures > v.live) emit(`sanity|impossible|${b}`, `${b} reports ${v.departures} departures against ${v.live} live listings, which is impossible.`);
    }
  }

  return lines.length ? { date: latest.date, lines, sent, sentNow } : null;
}

async function main() {
  const hook = process.env.SLACK_WEBHOOK_URL;
  // `--test` proves the Slack wiring end to end. Without it there is no way to
  // tell a correctly silent day from a broken webhook, since both look identical
  // from the outside: no message arrives either way.
  const isTest = process.argv.includes('--test');
  const payload = isTest
    ? { date: new Date().toISOString().slice(0, 10), lines: ['Delivery test. If you can read this, alerts are wired correctly and you will only hear from this app when something is actually unusual.'] }
    : build();

  if (!payload) { console.log('[notify] nothing notable today, staying silent'); return; }
  if (!hook) { console.log(`[notify] SLACK_WEBHOOK_URL not set, would have sent:\n  ${payload.lines.join('\n  ')}`); return; }

  // One line per finding, and nothing around it.
  //
  // Slack prints the app name and a timestamp above every message already, so a
  // header and a date line were repeating what the client had just said. A
  // message in this channel is rare by design; the finding should be the whole
  // of it.
  const body = message(
    payload.lines.length === 1
      ? payload.lines[0].replace(/[*_`<>]/g, '')
      : `${payload.lines.length} things worth knowing`,
    [
      section(payload.lines.map(l => `• ${l}`).join('\n')),
      ...(payload.lines.length > 1 ? [context(`<${SITE}|Open the dashboard>`)] : [])
    ]
  );

  let r = { ok: true };
  try { await post(hook, body); }
  catch (e) { r = { ok: false, status: e.message }; }
  // Only record the cooldown once Slack has actually accepted the message, so a
  // failed post is retried tomorrow rather than silently suppressed for days.
  if (r.ok && payload.sentNow) {
    const merged = { ...payload.sent, ...payload.sentNow };
    const cutoff = new Date(payload.date); cutoff.setDate(cutoff.getDate() - 30);
    for (const [k, d] of Object.entries(merged)) if (new Date(d) < cutoff) delete merged[k];
    writeSent(merged);
  }
  console.log(r.ok ? `[notify] sent ${payload.lines.length} item(s)` : `[notify] Slack rejected the post: HTTP ${r.status}`);
}

// Only run when invoked as a script. Importing this file used to post to Slack as
// a side effect of the import, so the pure helper above could not be tested
// without a webhook; the same guard was added to scrape.mjs and derive.mjs for the
// same reason.
// Never let notification trouble fail the capture.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => console.log('[notify] skipped after error:', e.message));
}
