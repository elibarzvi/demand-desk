// Sell-through tracking for Fashionphile.
//
// Resale inventory is one-of-one: each SKU is a single physical object. So a SKU
// that was live yesterday and is gone today has left the market, and the number
// of days between its listing date and its departure is its time to sell. That
// is the closest thing to a transaction feed available without private data.
//
// Departures are recorded permanently in each day's snapshot. The full live SKU
// set is far too large to append daily, so it lives in a single gzipped state
// file that is rewritten each run and committed for continuity between CI runs.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT, ensureDir } from './util.mjs';

export const STATE_DIR = path.join(ROOT, 'data', 'state');
// One pair of state files per source. Fashionphile keeps the historic `fp-`
// prefix so 71 days of continuity survives; new stores get their own id. Mixing
// two retailers into one state file would read every SKU absent from the other
// as a departure, inventing tens of thousands of sales on the first run.
const stateFile = (src = 'fp') => path.join(STATE_DIR, `${src}-live.json.gz`);
const prevFile = (src = 'fp') => path.join(STATE_DIR, `${src}-live-prev.json.gz`);

function readGz(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
  } catch (e) {
    console.warn(`[sellthrough] ${path.basename(file)} unreadable, ignoring:`, e.message);
    return null;
  }
}

function writeGz(file, data) {
  ensureDir(STATE_DIR);
  fs.writeFileSync(file, zlib.gzipSync(Buffer.from(JSON.stringify(data)), { level: 9 }));
}

// The daily workflow fires three times a day on purpose, and the scrape is meant
// to be idempotent: re-running overwrites the day rather than appending to it.
// A single state file would break that, because the second run of a day would
// diff today against today and record zero departures, silently erasing the day's
// sell-through. Keeping the previous day's state alongside the current one makes
// a re-run reproduce the same answer instead of destroying it.
export function readLiveState(date, src = 'fp') {
  const current = readGz(stateFile(src));
  const previous = readGz(prevFile(src));
  // Re-run of a day already captured: compare against the day before it.
  if (current && date && current.date === date) return previous;
  return current;
}

export function writeLiveState(state, src = 'fp') {
  const current = readGz(stateFile(src));
  // Rotate only when moving to a new day, so repeat runs cannot shift the baseline.
  if (current && current.date !== state.date) writeGz(prevFile(src), current);
  writeGz(stateFile(src), state);
}

function daysBetween(a, b) {
  if (!a || !b) return null;
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}

// Diff today's live SKUs against the stored state.
//
// `firstSeen` is the first day WE observed the SKU; `listed` is Fashionphile's own
// published_at. We prefer `listed` for days-to-sell because it predates our own
// history, and fall back to firstSeen when it is missing. Departures for SKUs we
// have never seen before cannot happen, so the first run only establishes state.
// A window has to be long enough not to produce a wild multiplier and short
// enough to describe one market period. The upper bound is per brand and wider
// than the file-level one, because a brand the crawl could not reach keeps its
// stored SKUs and legitimately comes back days later: on 2026-12-11 Rebag's
// Louis Vuitton was nine days stale while the state file itself was hours old.
const MIN_WINDOW_H = 2;
const MAX_WINDOW_H = 96;         // file level: clock skew, or a same-day rerun
const MAX_BRAND_GAP_H = 336;     // 14 days: beyond this a single window is a fiction

export function diffLive(prev, captures, date, modelBySku = new Map(), now = new Date()) {
  const brands = {};
  const capturedAt = now.toISOString();
  // `brandsAt` stamps each brand with the moment IT was captured, which is not
  // the moment the file was written: brands the crawl could not reach are
  // carried forward by the caller and must keep their original stamp, or their
  // next diff measures the gap from the wrong clock and books days of
  // departures as one day's.
  const nextState = { date, capturedAt, brands: {}, brandsAt: {} };

  // How long this diff actually covers. GitHub's cron drifts by hours, so the
  // gap between one capture and the next has ranged from 14h to 28h while every
  // reading was still labelled a daily rate. On 2026-09-23 a 14.0h window that
  // fell almost entirely in overnight US hours made sell-through look like it
  // had collapsed 75% across ten brands at once. Measuring the window lets the
  // rate be stated per 24h, so the series tracks the market rather than the
  // scheduler. Snapshots captured before this existed have no capturedAt, and
  // fall back to the raw figure.
  const prevAt = prev?.capturedAt ? new Date(prev.capturedAt) : null;
  const rawHours = prevAt ? (now - prevAt) / 3600000 : null;
  // Guard against a clock skew or a same-day rerun producing a wild multiplier.
  const windowHours = (rawHours != null && rawHours >= MIN_WINDOW_H && rawHours <= MAX_WINDOW_H)
    ? +rawHours.toFixed(2) : null;

  // Hours since this particular brand was last captured. Falls back to the
  // file's own stamp for state written before brandsAt existed.
  const gapFor = brand => {
    const at = prev?.brandsAt?.[brand] ?? prev?.capturedAt;
    if (!at) return null;
    const h = (now - new Date(at)) / 3600000;
    return Number.isFinite(h) ? h : null;
  };

  for (const cap of captures) {
    const prevBrand = prev?.brands?.[cap.brand] || null;
    const todaySkus = new Map(cap.skus.map(s => [s.sku, s]));
    const stateBrand = {};

    // Measured against this brand's own baseline, not the file's.
    const gapHours = gapFor(cap.brand);
    const brandWindow = (gapHours != null && gapHours >= MIN_WINDOW_H && gapHours <= MAX_BRAND_GAP_H)
      ? +gapHours.toFixed(2) : null;
    // Past the ceiling the SKUs still carry forward, keeping firstSeen and the
    // handle, but no rate is published: we cannot say when in those weeks the
    // missing items left, and a guessed rate is worse than a gap in the series.
    const tooStale = gapHours != null && gapHours > MAX_BRAND_GAP_H;
    const perDay = v => (v == null || brandWindow == null) ? v : +(v * 24 / brandWindow).toFixed(2);

    let arrivals = 0;
    for (const [sku, s] of todaySkus) {
      const before = prevBrand?.[sku];
      if (before) {
        // Carry the original dates and first price, but refresh today's asking
        // price beside them. `p` stays the price when we first saw the item and
        // `c` is what it asks now, so a markdown is visible without asking the
        // retailer again. `c` is only written when it differs, so an item that
        // never moves costs nothing.
        //
        // The handle is backfilled here, not only on arrival. Writing it only
        // for new items left 97% of stock without one, because almost
        // everything live was already in state from before the field existed,
        // and an item listed in October would never have gained one.
        const carried = { ...before };
        if (s.handle && !carried.h) carried.h = s.handle;
        if (s.price != null && s.price !== before.p) carried.c = s.price;
        else delete carried.c;
        stateBrand[sku] = carried;
      } else {
        arrivals++;
        // The model tag is stored with the SKU so a departure can still be
        // attributed after the item has left the live index.
        const model = modelBySku.get(sku);
        // `h` is the retailer's own slug. Kept because it is the only way back to
        // the listing later: an overdue row nobody can click is not worth much,
        // and re-deriving it would mean crawling the whole collection again. It
        // also carries the item's words, so a readable title comes out of it
        // without storing a second copy of the same text.
        stateBrand[sku] = { f: date, l: s.listed || date, p: s.price ?? null,
          ...(s.handle ? { h: s.handle } : {}), ...(model ? { m: model } : {}) };
      }
    }

    const departures = [];
    if (prevBrand) {
      for (const [sku, rec] of Object.entries(prevBrand)) {
        if (todaySkus.has(sku)) continue;
        const listed = rec.l || rec.f;
        departures.push({
          sku,
          model: rec.m ?? null,
          price: rec.p ?? null,
          listed,
          firstSeen: rec.f,
          days: daysBetween(listed, date),
          observedDays: daysBetween(rec.f, date)
        });
      }
    }

    nextState.brands[cap.brand] = stateBrand;
    nextState.brandsAt[cap.brand] = capturedAt;
    const turnoverRaw = prevBrand && Object.keys(prevBrand).length
      ? +(departures.length / Object.keys(prevBrand).length * 100).toFixed(2)
      : null;
    brands[cap.brand] = {
      live: cap.live,
      arrivals,
      departures: tooStale ? 0 : departures.length,
      // Stated per brand, because brands no longer share one window.
      windowHours: brandWindow,
      ...(tooStale ? { staleHours: +gapHours.toFixed(2) } : {}),
      // Turnover is departures measured against yesterday's live pool: the share
      // of standing inventory that cleared over the window. `turnoverPct` is
      // what was actually observed; `turnoverPctPerDay` scales it to 24h and is
      // what the series should trend, since the window itself varies.
      turnoverPct: tooStale ? null : turnoverRaw,
      turnoverPctPerDay: tooStale ? null : perDay(turnoverRaw),
      medianDaysToSell: tooStale ? null : median(departures.map(d => d.days).filter(d => d != null)),
      medianDeparturePrice: tooStale ? null : median(departures.map(d => d.price).filter(p => p != null)),
      events: tooStale ? [] : departures
    };
  }

  // Roll departures up by model so the weekly digest can say what actually sold,
  // not merely what is listed.
  const byModel = {};
  for (const [brand, v] of Object.entries(brands)) {
    for (const e of v.events) {
      if (!e.model) continue;
      const m = (byModel[e.model] ||= { brand, sold: 0, days: [], prices: [] });
      m.sold++;
      if (e.days != null) m.days.push(e.days);
      if (e.price != null) m.prices.push(e.price);
    }
  }
  for (const m of Object.values(byModel)) {
    m.medianDaysToSell = median(m.days);
    m.medianPrice = median(m.prices);
    delete m.days; delete m.prices;
  }

  return { brands, byModel, nextState, windowHours, baseline: !prev };
}

export function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}
