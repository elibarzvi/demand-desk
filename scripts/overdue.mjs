// Overdue listings: Fashionphile stock that has sat far longer than comparable
// pieces took to clear.
//
// Kept out of derive.mjs on purpose. Derive is a pure function of the snapshot
// log, which is what makes it safe to re-run and cheap to reason about. This
// reads the live SKU state as well and makes network calls to resolve titles and
// today's asking price, so it is its own step. If it fails the day's statistics
// are unaffected.
//
// Runs across all three retailers. A clearing model is built PER RETAILER, never
// pooled: Rebag's Hermès sits at about a third of Fashionphile's price level and
// the two clear at different speeds, so one shared baseline would call Rebag's
// stock permanently overdue and Fashionphile's permanently fresh. Keeping them
// apart is also what makes the comparison worth having: overdue at one shop and
// fresh at another says the piece is fine and the shop is slow.
//
// Reads : data/exports/fp-sold.csv       Fashionphile's departure log
//         data/exports/store-sold.csv    myGemma's and Rebag's, same shape
//         data/state/<src>-live.json.gz  what is live at each, with listing dates
// Writes: data/derived/overdue.json
//         data/exports/overdue.csv
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT, ensureDir, toCsv, writeFile } from '../src/lib/util.mjs';
import { buildClearingModel, findOverdue, enrichOverdue, enrichFromState, MIN_BAND_COMPS, OVERDUE_FACTOR } from '../src/lib/clearing.mjs';

const EXPORT_DIR = path.join(ROOT, 'data', 'exports');
const DERIVED_DIR = path.join(ROOT, 'data', 'derived');
const ENRICH_LIMIT = 60;

function readSoldCsv(file, extra = null) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const head = lines.shift().split(',');
  const iBrand = head.indexOf('brand'), iPrice = head.indexOf('price'), iDays = head.indexOf('days_to_sell');
  const iExtra = extra ? head.indexOf(extra) : -1;
  return lines.map(l => {
    const c = l.split(',');
    const row = { brand: c[iBrand], price: c[iPrice], daysToSell: c[iDays] };
    if (iExtra >= 0) row[extra] = c[iExtra];
    return row;
  });
}

async function main() {
  const offline = process.argv.includes('--offline');

  // Fashionphile's log has no store column; the stores share one file and are
  // split by it.
  const fpSold = readSoldCsv(path.join(EXPORT_DIR, 'fp-sold.csv'));
  const storeSold = readSoldCsv(path.join(EXPORT_DIR, 'store-sold.csv'), 'store');
  const soldBySource = { fashionphile: fpSold };
  for (const r of storeSold) (soldBySource[r.store] ||= []).push(r);

  const out = [];
  const models = {};
  const skipped = [];

  for (const [source, sold] of Object.entries(soldBySource)) {
    if (!sold.length) { skipped.push(`${source}: no departures logged`); continue; }

    const statePath = path.join(ROOT, 'data', 'state', `${source === 'fashionphile' ? 'fp' : source}-live.json.gz`);
    if (!fs.existsSync(statePath)) { skipped.push(`${source}: no live state`); continue; }
    const live = JSON.parse(zlib.gunzipSync(fs.readFileSync(statePath)).toString('utf8'));

    const model = buildClearingModel(sold);
    const brands = Object.keys(model.byBrand);
    if (!brands.length) {
      skipped.push(`${source}: no brand reaches ${MIN_BAND_COMPS * 5} departures yet`);
      continue;
    }
    models[source] = model.byBrand;

    const today = new Date().toISOString().slice(0, 10);
    const found = findOverdue(live, model, today, { source });
    out.push(...found);
    console.log(`[overdue] ${source}: ${found.length} overdue across ${brands.length} modelled brand(s)`);
  }

  if (!out.length) {
    console.log(`[overdue] nothing to report${skipped.length ? ` (${skipped.join('; ')})` : ''}`);
    return;
  }

  // Stores resolve from their own state, with no network call, because the
  // handle and today's price are already there. Fashionphile has neither in
  // state, so it still asks Algolia, and only for the rows that will be shown.
  enrichFromState(out.filter(i => i.source !== 'fashionphile'));
  const fp = out.filter(i => i.source === 'fashionphile').sort((a, b) => b.overdueRatio - a.overdueRatio);
  if (!offline) await enrichOverdue(fp, { limit: ENRICH_LIMIT });

  out.sort((a, b) => b.overdueRatio - a.overdueRatio);

  ensureDir(DERIVED_DIR); ensureDir(EXPORT_DIR);
  const payload = {
    generatedAt: new Date().toISOString(),
    factor: OVERDUE_FACTOR,
    minBandComps: MIN_BAND_COMPS,
    sources: Object.keys(models),
    skipped,
    model: models,
    items: out
  };
  fs.writeFileSync(path.join(DERIVED_DIR, 'overdue.json'), JSON.stringify(payload, null, 2) + '\n');

  const cols = ['source', 'brand', 'sku', 'title', 'price', 'current_price', 'markdown_pct', 'age_days',
    'band_p75_days', 'overdue_ratio', 'model', 'listed', 'url'];
  writeFile(path.join(EXPORT_DIR, 'overdue.csv'), toCsv(cols, out.map(i => ({
    source: i.source, brand: i.brand, sku: i.sku, title: i.title ?? '', price: i.price,
    current_price: i.currentPrice ?? '', markdown_pct: i.markdownPct ?? '',
    age_days: i.ageDays, band_p75_days: i.bandP75Days, overdue_ratio: i.overdueRatio,
    model: i.model ?? '', listed: i.listed ?? '', url: i.url ?? ''
  }))));

  const marked = out.filter(i => (i.markdownPct ?? 0) > 0).length;
  const high = out.filter(i => i.price >= 5000).length;
  console.log(`[overdue] ${out.length} overdue across ${Object.keys(models).length} retailer(s) `
    + `(${high} at $5k+, ${marked} already marked down) · threshold ${OVERDUE_FACTOR}x band p75`);
  if (skipped.length) console.log(`[overdue] skipped: ${skipped.join('; ')}`);
  for (const i of out.slice(0, 6)) {
    console.log(`   ${i.overdueRatio}x  ${i.source}/${i.brand} $${i.price.toLocaleString('en-US')} `
      + `· ${i.ageDays}d vs ${Math.round(i.bandP75Days)}d${i.markdownPct > 0 ? ` · -${i.markdownPct}%` : ''}`
      + `${i.title ? ` · ${i.title.slice(0, 46)}` : ''}`);
  }
}

main().catch(e => { console.error('[overdue] failed:', e.message); process.exitCode = 1; });
