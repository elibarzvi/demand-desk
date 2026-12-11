// Clearing-time model, and the overdue listings it exposes.
//
// Every other signal here describes a market. This one describes a counterparty.
// We know, per SKU, the day Fashionphile listed it and that it is still live. We
// also know from 18,000 inferred departures how long comparable pieces actually
// took to clear. An item far past that point is not a data point about supply,
// it is a seller whose capital has been dead for months, and that is the moment
// an offer lands.
//
// Two things make this honest rather than a plausible-looking ranking:
//
// Comparables are drawn per brand AND per price band, never per brand alone. A
// $1,200 Hermès accessory and a $25,000 Birkin are not the same market. In fact
// the bands run the opposite way to intuition: across 65 days the top price
// quintile of Hermès cleared in a median of 36 days against 64 for the bottom,
// and Chanel 43 against 76. Scarcity beats affordability at the top of a
// desirable house, so comparing an expensive item to its brand's overall median
// would make nearly every grail look overdue when it is merely expensive.
//
// The threshold is the 75th percentile of observed clearing time, not the
// median. Half of all items are slower than the median by definition, so a
// median threshold would flag half the market and mean nothing.
import crypto from 'node:crypto';
import { handlesFor } from './shopify.mjs';

export const MIN_BAND_COMPS = 30;   // below this a band cannot support a threshold
export const OVERDUE_FACTOR = 1.5;  // multiple of p75 before an item is called overdue
const BANDS = 5;

function quantile(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

export function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// `sold` is [{brand, price, daysToSell}]. Returns price-band clearing stats per
// brand. Bands are quintiles of that brand's own sold prices, so each brand is
// split where its own market actually divides rather than on fixed dollar lines.
export function buildClearingModel(sold) {
  const byBrand = {};
  const grouped = {};
  for (const r of sold) {
    const p = Number(r.price), d = Number(r.daysToSell);
    if (!Number.isFinite(p) || p <= 0) continue;
    if (!Number.isFinite(d) || d < 0 || d > 2000) continue;   // a bad listed date, not a 6-year listing
    (grouped[r.brand] ||= []).push([p, d]);
  }

  for (const [brand, rows] of Object.entries(grouped)) {
    if (rows.length < MIN_BAND_COMPS * BANDS) continue;       // too thin to split at all
    const prices = rows.map(([p]) => p).sort((a, b) => a - b);
    const cuts = [];
    for (let i = 1; i < BANDS; i++) cuts.push(prices[Math.floor(prices.length * i / BANDS)]);

    const edges = [0, ...cuts, Infinity];
    const bands = [];
    for (let i = 0; i < edges.length - 1; i++) {
      const lo = edges[i], hi = edges[i + 1];
      const days = rows.filter(([p]) => p >= lo && p < hi).map(([, d]) => d).sort((a, b) => a - b);
      bands.push({
        lo, hi: hi === Infinity ? null : hi,
        n: days.length,
        medianDays: quantile(days, 0.5),
        p75Days: quantile(days, 0.75),
        usable: days.length >= MIN_BAND_COMPS
      });
    }
    byBrand[brand] = { n: rows.length, bands };
  }
  return { byBrand, builtAt: new Date().toISOString() };
}

export function bandFor(model, brand, price) {
  const b = model.byBrand?.[brand];
  if (!b) return null;
  return b.bands.find(x => price >= x.lo && (x.hi == null || price < x.hi)) || null;
}

function daysBetween(fromIso, to) {
  const a = new Date(fromIso + 'T00:00:00Z'), b = new Date(to + 'T00:00:00Z');
  if (Number.isNaN(+a)) return null;
  return Math.round((b - a) / 86400000);
}

// Walk the live SKU state and return everything past OVERDUE_FACTOR x its band's
// p75. `liveState` is the gzipped state written by src/lib/sellthrough.mjs:
// { date, brands: { [brand]: { [sku]: {f: firstSeen, l: listed, p: price, m: model} } } }.
export function findOverdue(liveState, model, today, { factor = OVERDUE_FACTOR, minPrice = 0, source = 'fashionphile' } = {}) {
  const out = [];
  for (const [brand, skus] of Object.entries(liveState?.brands || {})) {
    for (const [sku, r] of Object.entries(skus || {})) {
      const price = Number(r.p);
      if (!Number.isFinite(price) || price < minPrice) continue;
      // `l` is Fashionphile's own published_at and predates our history; `f` is
      // merely the first day we looked. Preferring `l` keeps age honest for an
      // item that was already months old when tracking began.
      const since = r.l || r.f;
      const age = since ? daysBetween(since, today) : null;
      if (age == null || age < 0) continue;

      const band = bandFor(model, brand, price);
      if (!band || !band.usable || !band.p75Days) continue;
      const threshold = band.p75Days * factor;
      if (age <= threshold) continue;

      out.push({
        sku, brand, price, source,
        handle: r.h ?? null,
        // `c` is today's ask when it differs from the first one we saw, so a
        // markdown is known without asking the retailer again.
        currentPrice: r.c ?? null,
        model: r.m ?? null,
        listed: r.l ?? null,
        firstSeen: r.f ?? null,
        ageDays: age,
        bandLo: band.lo, bandHi: band.hi,
        bandMedianDays: band.medianDays,
        bandP75Days: band.p75Days,
        comps: band.n,
        overdueRatio: +(age / band.p75Days).toFixed(2)
      });
    }
  }
  out.sort((a, b) => b.overdueRatio - a.overdueRatio);
  return out;
}

// Fashionphile's handle ends with the SKU, so one search by SKU yields the URL,
// the title, and today's asking price. That last one is the point: an item that
// is both long overdue AND marked down since we first saw it is a seller who has
// already started conceding, which is a different conversation from one who has
// not. Bounded and best-effort; enrichment failing must never cost us the list.
const APP = 'NSJAZ0QG7K';
const KEY = 'e545a3cf82cf7dbc5ff39f49c214863e';
const INDEX = 'shopify_products_price_asc';

export async function enrichOverdue(items, { limit = 60, fetchImpl = fetch } = {}) {
  const attrs = encodeURIComponent(JSON.stringify(['sku', 'handle', 'title', 'price']));
  for (const it of items.slice(0, limit)) {
    try {
      const res = await fetchImpl(`https://${APP}-dsn.algolia.net/1/indexes/${INDEX}/query`, {
        method: 'POST',
        headers: { 'X-Algolia-Application-Id': APP, 'X-Algolia-API-Key': KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ params: `query=${encodeURIComponent(it.sku)}&hitsPerPage=1&attributesToRetrieve=${attrs}` })
      });
      if (!res.ok) continue;
      const hit = (await res.json()).hits?.[0];
      // Guard against a SKU-shaped query matching some other product's text.
      if (!hit || String(hit.sku) !== String(it.sku)) continue;
      it.title = hit.title ?? null;
      it.url = hit.handle ? `https://www.fashionphile.com/products/${hit.handle}` : null;
      const now = Number(hit.price);
      if (Number.isFinite(now)) {
        it.currentPrice = now;
        it.markdownPct = it.price > 0 ? +(((it.price - now) / it.price) * 100).toFixed(1) : null;
      }
    } catch { /* best effort: an unenriched row is still a usable row */ }
  }
  return items;
}

export function fingerprintModel(model) {
  return crypto.createHash('sha1').update(JSON.stringify(model.byBrand)).digest('hex').slice(0, 12);
}

// Store rows come back from the state alone, with no network call: the handle is
// the listing's own slug, so it yields both the link and a readable name. A
// stored title would be a second copy of the same words for about 40 KB a day.
export const STORE_BASE = { mygemma: 'https://mygemma.com', rebag: 'https://shop.rebag.com' };

// Short tokens split two ways and no rule based on length gets both right.
// Counted over the live handles: cc (2,185), pm (607), h (414), mm (204) and
// gm (199) are initialisms that have to stay upper, while on (1,139), in (205),
// de (135), a (83), to (80) and so (63) are ordinary words that read as
// shouting when they are. The old rule uppercased everything of two letters or
// fewer, which is why titles carried "Chanel SO Black", "Wallet ON Chain" and
// "Clash DE Cartier". Uppercase only what is on this list; title-case the rest,
// which is the safer default for a short token nobody has classified yet.
const INITIALISMS = new Set([
  'cc', 'pm', 'mm', 'gm', 'nm', 'tpm', 'bb', 'xl', 'xs', 'sm', 'lg',
  'h', 'x', 'ii', 'iii', 'k', 'lv', 'cd', 'gg', 'tm', 'dh', 'hh', 'oz',
  'pvc', 'usa', 'uv',
]);

// Rebag's 21 department prefixes, taken from the live handles, plus myGemma's
// numeric id. The old list named seven of them and missed the other fourteen,
// so titles opened with "Earrings", "Bracelet" or "Brooch". This is now only a
// fallback: when the brand is known, cutting to it removes the department too,
// which is why that list no longer has to keep pace with Rebag's catalogue.
const CATEGORY_PREFIX = /^(accessories|apparel|belts|bracelet|brooch|card|cufflinks|earrings|hair|handbags?|jewell?ry|necklace|pendant|pouches|ring|scarves|shoes|sunglasses|toiletry|wallets?|watch(es)?|z?\d+)-/;

const titleCase = words => words
  .map(w => (INITIALISMS.has(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
  .join(' ');

// The handle is `[category|id]-[brand]-[description]-[sku]`, and both ends need
// trimming. Measured over the 42k live handles rather than guessed:
//
//   Leading token is one of 21 categories on Rebag (handbags, earrings, bracelet,
//   brooch, pouches, toiletry, ...) or a numeric id on myGemma. The old list named
//   seven and missed the rest, so roughly 7k titles opened with "Earrings" or
//   "Bracelet". Rather than chase a list that grows whenever Rebag adds a
//   department, this cuts to the brand, which has to be in there anyway.
//
//   Trailing sku is 7 to 11 digits, and on 4,206 Rebag handles a size is fused to
//   the front of it: pm3677833, mini3921672, tpm3913655. The old /-\d{5,}$/ only
//   matched a clean digit run, so those kept the whole thing and read "Pm3677833".
//   Stripping just the digits keeps the size, which is the one word on a Rebag
//   handle worth keeping: size is how a Birkin 25 is told from a 30.
//
//   The 5,6-digit floor is raised to 7 because myGemma puts real numbers at the
//   end, as in a belt's "-65-26". Those are two and three digits, so they survive
//   either way, but nothing in the data needs a floor below seven.
export function titleFromHandle(handle, brand) {
  if (!handle) return null;
  const trimmed = String(handle).replace(/-?\d{7,}$/, '');
  let h = null;

  // Cut past the brand, taking the category prefix with it.
  if (brand) {
    // Longest alias first. Dior's are ['dior', 'christian-dior'], and matching
    // the short one cuts inside "christian-dior" and leaves "Christian" behind.
    const aliases = [...handlesFor(brand)].sort((a, b) => b.length - a.length);
    // FIRST occurrence, not the last. Cutting to the last destroys real words
    // whenever the house name sits inside the model name: Cartier's "Clash de
    // Cartier" and "Panthère de Cartier" both collapsed to a bare "Bracelet",
    // and Dior's "Diortravel" and "Diorama" are the same shape.
    const cut = str => {
      for (const a of aliases) {
        const at = str.indexOf(`${a}-`);
        if (at >= 0) return str.slice(at + a.length + 1);
        // The handle can also end on the brand, as in bracelet-hermes-1447283.
        // Returning '' says "found it, nothing follows", which is distinct from
        // the null below: null falls through to the department strip, and that
        // would hand the brand back for the caller to prepend onto itself.
        if (str === a || str.endsWith(`-${a}`)) return '';
      }
      return null;
    };
    const once = cut(trimmed);
    if (once !== null) {
      h = once;
      // The brand can repeat straight after itself, or across a gender word:
      // Rebag writes both shoes-hermes-hermes-studded-boots and
      // apparel-hermes-womens-hermes-cardigan. Keep taking a repeat off the
      // front while one is there. Only a LEADING repeat is taken, which is what
      // keeps the brand inside a model name safe: "Black Quilted Lambskin
      // Chanel 19" and "Clash De Cartier" never start the remainder, so they
      // survive while "Hermès Hermes Studded Boots" does not.
      for (let i = 0; i < 4; i++) {
        const g = h.match(/^(womens|mens)-/);
        const rest = g ? h.slice(g[0].length) : h;
        if (!aliases.some(a => rest === a || rest.startsWith(`${a}-`))) {
          if (g) h = rest;
          break;
        }
        h = cut(rest) ?? rest;
      }
    }
  }

  // No brand to cut to, or a handle that never names it. Strip the department
  // word instead and leave the rest, which keeps the brand in the title for a
  // caller that is not going to prepend it.
  if (h === null) h = trimmed.replace(CATEGORY_PREFIX, '');

  const words = h.split('-').filter(Boolean);
  return words.length ? titleCase(words) : null;
}

// Fill in what a store row needs from what the state already holds.
export function enrichFromState(items) {
  for (const it of items) {
    const base = STORE_BASE[it.source];
    if (!base || !it.handle) continue;
    it.url = `${base}/products/${it.handle}`;
    // titleFromHandle now cuts the brand out, so prepending it names the house
    // exactly once. It used to be prepended on top of a handle that still
    // carried it, which read "Hermès Hermes Picotin" and "Louis Vuitton Louis
    // Vuitton X TM Capucines" on every store row.
    const named = titleFromHandle(it.handle, it.brand);
    it.title = named ? `${it.brand} ${named}` : it.brand;
    if (it.currentPrice != null && it.price > 0) {
      it.markdownPct = +(((it.price - it.currentPrice) / it.price) * 100).toFixed(1);
    }
  }
  return items;
}
