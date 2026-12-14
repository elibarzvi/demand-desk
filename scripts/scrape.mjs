// Daily capture. Pulls the live sources (Mirror API, Fashionphile Algolia, eBay,
// folds in the periodic index reports, and writes one append-only snapshot per day.
//
// Design goals:
//  - Never crash the daily log. If a source fails, record it in capture.errors and
//    fall back (carry-forward or empty) so the daily record stays complete.
//  - Public endpoints only, once per day. Mirror's Terms discourage automated
//    extraction; this is a low-volume personal market tracker of public data.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ROOT, SNAP_DIR, today, ensureDir, writeFile, previousSnapshot } from '../src/lib/util.mjs';
import { SEGMENTS, captureSegment, MODELS, captureModel } from '../src/lib/fashionphile.mjs';
// Brand and keyword lists all resolve from src/data/tracking.json.
import { EBAY_BRANDS, SEARCH_KEYWORDS, TREND_ANCHOR, TREND_BATCHES } from '../src/lib/tracking.mjs';
import { readLiveState, writeLiveState, diffLive } from '../src/lib/sellthrough.mjs';
import { STORES, captureStore, plausibleBrands } from '../src/lib/shopify.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const deaccent = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
const cleanLines = t => t.split('\n').map(l => l.trim()).filter(Boolean);

// ---- Mirror: public JSON API (Google Cloud Run) ----
// The site's own backend. /api/hunt = live requests (with exact requestCount),
// /api/products = sourcer inventory. Cleaner + more accurate than scraping the SPA.
const MIRROR_API = 'https://mirror-api-109630828579.us-central1.run.app';
export async function scrapeMirror(fetchImpl = fetch) {
  const [hunt, products] = await Promise.all([
    fetchImpl(MIRROR_API + '/api/hunt').then(r => { if (!r.ok) throw new Error('hunt HTTP ' + r.status); return r.json(); }),
    fetchImpl(MIRROR_API + '/api/products').then(r => { if (!r.ok) throw new Error('products HTTP ' + r.status); return r.json(); })
  ]);
  const huntOut = (hunt || []).map(h => ({
    brand: h.brand, item: h.title, requesters: h.requestCount ?? 0,
    color: h.color || null, category: (h.categoryTags || [])[0] || null
  })).sort((a, b) => b.requesters - a.requesters);
  // A listing with no price is not a priced listing. This filter was
  // `p.price != null`, and 0 != null, so listings carrying no price at all were
  // published as costing nothing: on 2026-12-14, 15 of 24 live listings (Hermès,
  // Cartier and Rolex, with originalPrice, display_price and buyer_price all null
  // too) and 1,872 of the 3,188 rows in mirror-inventory-priced.csv, 58% of the
  // file. A zero in a CSV is a number, not a blank, so nothing reading that export
  // could tell a missing price from a free handbag.
  const priced = (products || []).filter(p => Number(p.price) > 0);
  const inventoryPriced = priced.map(p => ({
    brand: p.brand, item: p.title, price: p.price, category: (p.categoryTags || [])[0] || null
  }));
  // Counted rather than dropped in silence. Excluding the unpriced moves the
  // published figure from 24 to 9, and with no number saying where the other 15
  // went that reads as an inventory collapse instead of a filter correction.
  const inventoryUnpriced = (products || []).length - priced.length;
  const counts = {};
  // Deliberately every product, priced or not: this is the supply mix, and a
  // listing with no price is still a listing the sourcers are carrying.
  (products || []).forEach(p => { counts[p.brand] = (counts[p.brand] || 0) + 1; });
  const inventoryCounts = Object.entries(counts).map(([brand, count]) => ({ brand, count })).sort((a, b) => b.count - a.count);
  // The newest write upstream. Both endpoints stamp every record and this capture
  // threw those stamps away, so when Mirror's derived fields sat byte-identical
  // for 76 days nothing in the snapshot could say whether the business was dormant
  // or a writer had stopped: the question needed someone's memory to answer. A
  // stamp answers it from the data, and it moves on the day anyone touches a
  // record even when brand, item and price do not change. ISO-8601 in UTC sorts
  // lexicographically, so a plain sort finds the latest.
  const lastWrite = [...(hunt || []), ...(products || [])]
    .flatMap(r => [r.updatedAt, r.createdAt])
    .filter(Boolean).map(String).sort().pop() || null;
  // Judged on the raw payloads, not on the pricing filter: every product being
  // unpriced is a story about pricing, not an empty API, and the old wording of
  // this guard would have called it "no data" and carried yesterday's instead.
  if (huntOut.length === 0 && (products || []).length === 0) throw new Error('Mirror API returned no data');
  return { status: 'ok', via: 'api', site: 'https://mirrorconcierge.com', lastWrite, hunt: huntOut, inventoryPriced, inventoryUnpriced, inventoryCounts };
}

// ---- Fashionphile: public Algolia search index (search-only key, safe to commit) ----
// Each brand is captured as one comparable segment (handbags, or fine jewelry for
// Cartier) with exact price percentiles over the whole live inventory, plus every
// live SKU so departures can be diffed into real sell-through. See
// src/lib/fashionphile.mjs for why the old "lowest price" read was meaningless.
// A source can return structurally valid but semantically worthless data. On
// 2026-08-10 the Algolia index was mid-rebuild and answered with 41 Chanel
// listings instead of 7326, yet every field was well formed, so the capture was
// recorded as ok. That single day inflated the standard deviation of every
// affected series by three to eight times and suppressed real breakouts for
// weeks afterwards.
//
// The only cheap defence is a plausibility check against yesterday. Inventory of
// this size does not halve overnight, so a collapse of that scale is a broken
// read, not a market event. Throwing here routes into the existing carry-forward
// path and, importantly, leaves the SKU state untouched, so sell-through is not
// handed a phantom set of departures.
const IMPLAUSIBLE_DROP = 0.5;

function assertPlausible(focus, prev) {
  const prevFocus = prev?.sources?.fashionphile?.focus || [];
  if (!prevFocus.length) return;
  const total = focus.reduce((a, f) => a + (f.liveAll ?? 0), 0);
  const prevTotal = prevFocus.reduce((a, f) => a + (f.liveAll ?? f.count ?? 0), 0);
  if (!prevTotal || !total) {
    if (prevTotal && !total) throw new Error(`implausible capture: 0 listings against ${prevTotal} yesterday`);
    return;
  }
  if (total < prevTotal * IMPLAUSIBLE_DROP) {
    throw new Error(`implausible capture: ${total} listings against ${prevTotal} yesterday, a ${Math.round((1 - total / prevTotal) * 100)}% collapse`);
  }
}

async function scrapeFashionphile(prev) {
  const focus = [];
  const errors = [];
  for (const seg of SEGMENTS) {
    try {
      focus.push(await captureSegment(seg));
    } catch (e) {
      errors.push(`${seg.brand}: ${e.message || e}`);
    }
  }
  if (!focus.length) throw new Error('no Fashionphile data returned');
  assertPlausible(focus, prev);

  // Per-model capture. Brand aggregates cannot answer "is the Birkin 25 moving",
  // which is the level an actual buying decision works at.
  const models = [];
  for (const m of MODELS) {
    try { models.push(await captureModel(m)); }
    catch (e) { errors.push(`${m.brand} ${m.model}: ${e.message || e}`); }
  }

  return {
    status: errors.length ? 'partial' : 'ok',
    name: 'Fashionphile', via: 'algolia',
    ...(errors.length ? { segmentErrors: errors } : {}),
    focus, models
  };
}

// ---- eBay: official Browse API via client-credentials OAuth. Keys come from env
// (GitHub Actions secrets EBAY_CLIENT_ID / EBAY_CLIENT_SECRET), so it stays disabled
// on local runs unless those are exported. Active fixed-price listing count + floor
// price per brand — a large, legitimate demand/supply signal. ----
async function ebayToken() {
  const id = process.env.EBAY_CLIENT_ID, secret = process.env.EBAY_CLIENT_SECRET;
  if (!id || !secret) throw new Error('eBay credentials not set');
  const basic = Buffer.from(`${id}:${secret}`).toString('base64');
  const r = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: { 'Authorization': `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials&scope=' + encodeURIComponent('https://api.ebay.com/oauth/api_scope')
  });
  if (!r.ok) throw new Error(`eBay OAuth HTTP ${r.status}`);
  const j = await r.json();
  if (!j.access_token) throw new Error('eBay OAuth returned no token');
  return j.access_token;
}
async function scrapeEbay() {
  const token = await ebayToken();
  const focus = [];
  for (const brand of EBAY_BRANDS) {
    try {
      const url = 'https://api.ebay.com/buy/browse/v1/item_summary/search'
        + '?q=' + encodeURIComponent(brand)
        + '&limit=1&sort=price'
        + '&filter=' + encodeURIComponent('buyingOptions:{FIXED_PRICE},price:[100..],priceCurrency:USD'); // $100 floor cuts junk (stickers, cases)
      const r = await fetch(url, { headers: { 'Authorization': `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const pv = j.itemSummaries?.[0]?.price?.value;
      focus.push({ brand, total: j.total ?? null, low: pv != null ? Math.round(Number(pv)) : null });
    } catch (e) {
      focus.push({ brand, total: null, low: null, error: String(e.message || e) });
    }
  }
  if (!focus.some(f => f.total != null)) throw new Error('no eBay data returned');
  return { status: 'ok', via: 'browse-api', focus };
}

// ---- Search volume: Google monthly searches per brand keyword, via DataForSEO
// (paid keyword API). Credentials from env (DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD).
// One cheap request/day for all keywords — the real search-demand number that layers
// onto every brand row (eBay included). ----
async function scrapeSearchVolume() {
  const login = process.env.DATAFORSEO_LOGIN, pass = process.env.DATAFORSEO_PASSWORD;
  if (!login || !pass) throw new Error('DataForSEO credentials not set');
  const basic = Buffer.from(`${login}:${pass}`).toString('base64');
  const r = await fetch('https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live', {
    method: 'POST',
    headers: { 'Authorization': `Basic ${basic}`, 'Content-Type': 'application/json' },
    body: JSON.stringify([{ keywords: SEARCH_KEYWORDS.map(k => k.keyword), location_code: 2840, language_code: 'en' }]) // 2840 = United States
  });
  if (!r.ok) throw new Error(`DataForSEO HTTP ${r.status}`);
  const j = await r.json();
  const results = j.tasks?.[0]?.result || [];
  const byKw = {};
  results.forEach(x => { byKw[(x.keyword || '').toLowerCase()] = x.search_volume; });
  const focus = SEARCH_KEYWORDS.map(k => ({ brand: k.brand, keyword: k.keyword, volume: byKw[k.keyword.toLowerCase()] ?? null }));
  if (!focus.some(f => f.volume != null)) throw new Error('no search volume returned');
  return { status: 'ok', via: 'dataforseo', focus };
}

// ---- Google Trends (DataForSEO): DAILY search interest (0-100 index) per brand over
// the last 30 days — the demand *direction/momentum* signal (vs monthly volume = size).
// Max 5 keywords/request, so 9 brands = 2 batched calls. Same DataForSEO creds. ----
// Google Trends normalizes its 0-100 index WITHIN a single request, so two
// independent batches are two different scales and cannot be compared. The old
// code did exactly that: batch 1 peaked on Chanel=100 and batch 2 on Dior=100,
// which rendered Dior as Chanel's equal despite a third of its search volume.
//
// The fix is the standard one: carry a shared anchor keyword in every batch and
// rescale each batch so the anchor lines up. Chanel is the anchor because it is
// large and stable, and it is a tracked brand anyway so it costs no extra slot.
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

async function scrapeGoogleTrends() {
  const login = process.env.DATAFORSEO_LOGIN, pass = process.env.DATAFORSEO_PASSWORD;
  if (!login || !pass) throw new Error('DataForSEO credentials not set');
  const basic = Buffer.from(`${login}:${pass}`).toString('base64');

  const raw = [];
  for (const batch of TREND_BATCHES) {
    const keywords = [TREND_ANCHOR, ...batch];          // anchor always occupies slot 0
    const body = [{ keywords: keywords.map(b => b.keyword), location_code: 2840, time_range: 'past_30_days', type: 'web' }];
    const r = await fetch('https://api.dataforseo.com/v3/keywords_data/google_trends/explore/live', {
      method: 'POST', headers: { 'Authorization': `Basic ${basic}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!r.ok) throw new Error(`Google Trends HTTP ${r.status}`);
    const j = await r.json();
    const result = j.tasks?.[0]?.result?.[0];
    const graph = (result?.items || []).find(it => it.type === 'google_trends_graph') || (result?.items || [])[0];
    const data = graph?.data || [];
    const series = keywords.map((b, k) => ({
      brand: b.brand, keyword: b.keyword,
      series: data.map(d => ({ date: d.date_from, value: Array.isArray(d.values) ? d.values[k] : null })).filter(p => p.value != null)
    }));
    raw.push(series);
  }

  // Rescale every batch onto the first batch's anchor level.
  const anchorLevel = batchIndex => mean((raw[batchIndex][0].series || []).map(p => p.value).filter(v => v != null));
  const base = anchorLevel(0);
  const focus = [];
  raw.forEach((series, bi) => {
    const level = anchorLevel(bi);
    const scale = (base && level) ? base / level : 1;
    series.forEach((s, si) => {
      if (si === 0 && bi > 0) return;                   // anchor is only emitted once
      focus.push({
        brand: s.brand, keyword: s.keyword, scale: +scale.toFixed(4),
        series: s.series.map(p => ({ date: p.date, value: +(p.value * scale).toFixed(1) }))
      });
    });
  });

  if (!focus.some(f => f.series.length)) throw new Error('no Google Trends data returned');

  // Cross-DAY comparability, which the anchor above does not give us. Google
  // renormalizes the whole 30-day window to max=100 on every request, so when the
  // window slides and its peak changes, every value rescales at once. Storing the
  // raw last point made all five batch-one brands appear to surge together on
  // 2026-08-30; Louis Vuitton's raw value swung 78% over eight days while its
  // level relative to the other brands swung 25%.
  //
  // Dividing each brand by the mean across all brands that day cancels the shared
  // rescaling factor, because it multiplies every brand equally. The result is a
  // relative interest index: comparable across days, and defined for the anchor
  // too, which a ratio against the anchor would not be.
  const dates = [...new Set(focus.flatMap(f => f.series.map(p => p.date)))].sort();
  const meanByDate = {};
  for (const d of dates) {
    const vals = focus.map(f => f.series.find(p => p.date === d)?.value).filter(v => v != null);
    if (vals.length) meanByDate[d] = vals.reduce((a, b) => a + b, 0) / vals.length;
  }
  for (const f of focus) {
    f.rel = f.series
      .filter(p => meanByDate[p.date])
      .map(p => ({ date: p.date, value: +(p.value / meanByDate[p.date]).toFixed(4) }));
  }

  return { status: 'ok', via: 'dataforseo-google-trends', anchor: TREND_ANCHOR.keyword, relativeTo: 'mean-of-tracked-brands', focus };
}

// ---- Freshness ----
// Mirror's request feed sat byte-identical for 22 straight days while the
// dashboard presented it as live demand. Nothing in the pipeline noticed, because
// nothing was looking. Fingerprint each source's payload every run and carry a
// consecutive-unchanged counter, so a frozen source announces itself on day 2
// instead of being discovered by hand a month later.
function fingerprint(source) {
  if (!source) return null;
  const { status, capturedAt, fetchedOn, carriedFrom, error, errors, segmentErrors, scale, ...rest } = source;
  return crypto.createHash('sha1').update(JSON.stringify(rest)).digest('hex').slice(0, 12);
}

function freshness(sources, prev, date) {
  const prevF = prev?.capture?.freshness || {};
  const out = {};
  for (const [name, src] of Object.entries(sources)) {
    const fp = fingerprint(src);
    const before = prevF[name];
    const same = before && before.fingerprint === fp;
    out[name] = {
      fingerprint: fp,
      unchangedDays: same ? (before.unchangedDays ?? 0) + 1 : 0,
      lastChanged: same ? (before.lastChanged || null) : date
    };
  }
  return out;
}

async function main() {
  const date = today();
  const prev = previousSnapshot(date + '~');        // includes today, so a re-run can carry from its own earlier pass
  const prevDay = previousSnapshot(date);            // strictly earlier day, for day-over-day comparisons
  const errors = [];
  const indices = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'data', 'indices.json'), 'utf8'));
  delete indices._comment;

  let mirror;
  try { mirror = await scrapeMirror(); }
  catch (e) {
    errors.push({ source: 'mirror', error: String(e.message || e) });
    mirror = prev?.sources?.mirror ? { ...prev.sources.mirror, status: 'carried' } : { status: 'error', lastWrite: null, hunt: [], inventoryPriced: [], inventoryUnpriced: 0, inventoryCounts: [] };
  }

  let fashionphile, sellThrough = { status: 'unavailable', brands: {} };
  try {
    fashionphile = await scrapeFashionphile(prevDay);
    // Diff today's live SKUs against yesterday's state to derive sell-through.
    // The SKU lists themselves are huge, so they go to the rolling state file and
    // only the departure events (the actual signal) land in the snapshot.
    const prevState = readLiveState(date);
    const modelBySku = new Map();
    for (const m of fashionphile.models || []) {
      for (const sku of m.skus || []) modelBySku.set(sku, m.model);
    }
    const { brands, byModel, nextState, windowHours, baseline } = diffLive(prevState, fashionphile.focus, date, modelBySku);
    writeLiveState(nextState);
    sellThrough = { status: baseline ? 'baseline' : 'ok', via: 'sku-diff', windowHours, brands, byModel };
    // SKU lists are far too large to append daily; they live in the state file.
    fashionphile.focus = fashionphile.focus.map(({ skus, ...rest }) => rest);
    fashionphile.models = (fashionphile.models || []).map(({ skus, ...rest }) => rest);
  } catch (e) {
    errors.push({ source: 'fashionphile', error: String(e.message || e) });
    fashionphile = { status: 'error', name: 'Fashionphile', focus: [] };
  }

  let ebay;
  try { ebay = await scrapeEbay(); }
  catch (e) {
    if (process.env.EBAY_CLIENT_ID) errors.push({ source: 'ebay', error: String(e.message || e) });
    ebay = { status: process.env.EBAY_CLIENT_ID ? 'error' : 'unconfigured', focus: [] };
  }

  // Google Ads search volume is a MONTHLY average. Across the first 24 days of
  // this log it returned a single unchanging value for 8 of 9 brands, so fetching
  // it daily bought nothing and cost a paid call each time. Refresh it weekly (or
  // whenever the carried value is missing) and carry it forward in between.
  let searchVolume;
  const prevVol = prev?.sources?.search_volume;
  const volIsFresh = prevVol && (prevVol.focus || []).some(f => f.volume != null);
  const isRefreshDay = new Date(date + 'T00:00:00Z').getUTCDay() === 1;   // Monday
  if (!volIsFresh || isRefreshDay) {
    try { searchVolume = await scrapeSearchVolume(); }
    catch (e) {
      if (process.env.DATAFORSEO_LOGIN) errors.push({ source: 'search_volume', error: String(e.message || e) });
      searchVolume = volIsFresh
        ? { ...prevVol, status: 'carried', carriedFrom: prevVol.fetchedOn || prev.date }
        : { status: process.env.DATAFORSEO_LOGIN ? 'error' : 'unconfigured', focus: [] };
    }
  } else {
    searchVolume = { ...prevVol, status: 'carried', carriedFrom: prevVol.fetchedOn || prev.date };
  }
  if (searchVolume.status === 'ok') searchVolume.fetchedOn = date;

  let googleTrends;
  try { googleTrends = await scrapeGoogleTrends(); }
  catch (e) {
    if (process.env.DATAFORSEO_LOGIN) errors.push({ source: 'google_trends', error: String(e.message || e) });
    googleTrends = { status: process.env.DATAFORSEO_LOGIN ? 'error' : 'unconfigured', focus: [] };
  }

  // The RealReal and Vestiaire are edge-blocked to servers, so they're report-based
  // reference sources carried from src/data/indices.json.
  const { therealreal: trrReport, vestiaire: vcReport, ...periodicIndices } = indices;

  // myGemma and Rebag, both on Shopify's public products.json. Each gets its own
  // sell-through state keyed by store id, because one shared file would read
  // every SKU absent from the other store as a departure. Each store fails on its
  // own: a crawl that cannot complete is dropped for the day rather than diffed,
  // since a half-fetched catalogue looks exactly like a mass sell-off.
  // Same brand list the rest of the capture uses, so a brand added to
  // tracking.json reaches all three retailers rather than only Fashionphile.
  const SHOP_BRANDS = [...new Set(SEGMENTS.map(x => x.brand))];
  const shops = {};
  for (const store of STORES) {
    try {
      const cap = await captureStore(store, SHOP_BRANDS);
      const prevState = readLiveState(date, store.id);
      const focus = Object.entries(cap.brands).map(([brand, v]) => ({
        brand, live: v.live, price: v.price,
        skus: cap.skus.filter(s => s.brand === brand)
      }));
      const { diffable, suspect } = plausibleBrands(focus, prevState?.brands);
      const { brands, nextState, windowHours, baseline } = diffLive(prevState, diffable, date);
      // Carry forward everything we did not diff, so one bad response costs a day
      // of readings for that brand rather than its whole history.
      for (const [b, v] of Object.entries(prevState?.brands || {})) {
        if (!nextState.brands[b]) nextState.brands[b] = v;
      }
      // A carried-forward brand must keep the time it was really captured.
      // Without this its stored SKUs look freshly observed, and the next diff
      // that does reach it measures the gap from this run: on 2026-12-11 Rebag's
      // Louis Vuitton had been carried for nine days behind a state file that
      // was hours old, so its next reading would have booked nine days of
      // departures as one day's and then scaled that up to a 24h rate.
      for (const [b, at] of Object.entries(prevState?.brandsAt || {})) {
        if (!nextState.brandsAt[b]) nextState.brandsAt[b] = at;
      }
      // State written before brandsAt existed has no stamps at all. The file's
      // own capturedAt is the best evidence for those, and the 14-day ceiling in
      // diffLive catches any that are older than a window can describe.
      for (const b of Object.keys(nextState.brands)) {
        if (!nextState.brandsAt[b] && prevState?.capturedAt) nextState.brandsAt[b] = prevState.capturedAt;
      }
      if (suspect.length) {
        // Why a brand was held back matters as much as that it was. A brand the
        // store rate-limited and one it has stopped carrying both arrive here
        // as "absent from this capture"; until 2026-12-11 that was all we ever
        // saw, so seven brands of ten failing on HTTP 429 read as a quiet
        // market for days. `cap.failed` carries the real reason, so say it.
        const why = cap.failed.length ? `; could not crawl: ${cap.failed.join('; ')}` : '';
        errors.push({ source: store.id, error: `not diffed, implausible counts: ${suspect.join('; ')}${why}` });
        console.log(`[scrape] ${store.id}: held back ${suspect.length} brand(s): ${suspect.join('; ')}`);
      }
      // A crawl can fail without any brand being held back (nothing to
      // contradict yet), so this is reported on its own terms, not under
      // `suspect`.
      if (cap.failed.length) {
        console.log(`[scrape] ${store.id}: ${cap.failed.length} brand(s) could not be crawled: ${cap.failed.join('; ')}`);
      }
      writeLiveState(nextState, store.id);
      shops[store.id] = {
        // `captureStore` already decides this. Hardcoding 'ok' here threw away
        // the one signal that said the sweep was incomplete.
        status: cap.status, label: store.label, pages: cap.pages,
        products: cap.products, live: cap.live,
        focus: focus.map(({ skus, ...rest }) => rest),
        empty: cap.empty, failed: cap.failed, suspect,
        waited: cap.waited, retried: cap.retried,
        sellThrough: { status: baseline ? 'baseline' : 'ok', via: 'sku-diff', windowHours, brands }
      };
      const slow = cap.retried ? `, ${cap.retried} retr${cap.retried === 1 ? 'y' : 'ies'} waiting ${Math.round(cap.waited / 1000)}s` : '';
      console.log(`[scrape] ${store.id}: ${cap.live} live over ${cap.pages} pages, ${Object.keys(cap.brands).length} brands, status ${cap.status}${slow}`);
    } catch (e) {
      errors.push({ source: store.id, error: String(e.message || e) });
      shops[store.id] = prev?.sources?.[store.id]
        ? { ...prev.sources[store.id], status: 'carried' }
        : { status: 'error', focus: [] };
      console.log(`[scrape] ${store.id}: ${e.message}`);
    }
  }

  const sources = {
      mirror,
      fashionphile,
      fp_sell_through: sellThrough,
      mygemma: shops.mygemma,
      rebag: shops.rebag,
      ebay,
      search_volume: searchVolume,
      google_trends: googleTrends,
      therealreal: { status: 'reference', ...trrReport },
      vestiaire: { status: 'reference', ...vcReport },
      indices: { status: 'reference', ...periodicIndices }
  };

  const snapshot = {
    date,
    capturedAt: new Date().toISOString(),
    capture: { method: 'scrape', errors, freshness: freshness(sources, prevDay, date) },
    sources
  };

  ensureDir(SNAP_DIR);
  writeFile(path.join(SNAP_DIR, `${date}.json`), JSON.stringify(snapshot, null, 2) + '\n');
  console.log(`[scrape] wrote ${date}.json — mirror:${mirror.status} hunt:${mirror.hunt?.length ?? 0} inv:${mirror.inventoryPriced?.length ?? 0}${mirror.inventoryUnpriced ? `+${mirror.inventoryUnpriced} unpriced` : ''} fashionphile:${fashionphile.status}(${fashionphile.focus?.length ?? 0}) ebay:${ebay.status}(${(ebay.focus || []).filter(f => f.total != null).length}) searchvol:${searchVolume.status}(${(searchVolume.focus || []).filter(f => f.volume != null).length}) trends:${googleTrends.status}(${(googleTrends.focus || []).filter(f => f.series?.length).length})` + (errors.length ? ` (errors: ${errors.map(e => e.source).join(', ')})` : ''));
}

// Only run when invoked as a script. Importing this file used to start a real
// capture: during the 2026-12-11 rate-limit work a syntax check done by importing
// it crawled three retailers and overwrote two live state files before it could be
// stopped. Tests import scrapeMirror; nothing should crawl because they did.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
