// Fixtures for the clearing-time model behind the overdue list.
//
// The failure mode here is quiet and expensive: a threshold built from too few
// comparables, or from the wrong price band, produces a confident ranking of
// nonsense. These pin the guards rather than the happy path.
import assert from 'node:assert/strict';
import { buildClearingModel, bandFor, findOverdue, enrichOverdue, enrichFromState, titleFromHandle, MIN_BAND_COMPS } from '../src/lib/clearing.mjs';

// Helper: n sold rows for one brand at a given price and clearing time.
const rows = (brand, price, days, n) =>
  Array.from({ length: n }, () => ({ brand, price, daysToSell: days }));

// --- model construction ----------------------------------------------------

// Five price tiers, well above the per-band minimum, with clearing time that
// FALLS as price rises, which is the real shape in this market.
const sold = [
  ...rows('Hermès', 1000, 90, 40),
  ...rows('Hermès', 3000, 70, 40),
  ...rows('Hermès', 6000, 60, 40),
  ...rows('Hermès', 12000, 50, 40),
  ...rows('Hermès', 25000, 30, 40),
];
const model = buildClearingModel(sold);
assert.ok(model.byBrand['Hermès'], 'brand with ample history should be modelled');
assert.equal(model.byBrand['Hermès'].bands.length, 5, 'should split into five bands');
assert.ok(model.byBrand['Hermès'].bands.every(b => b.usable), 'every band here clears the comp minimum');

// A cheap item and a grail must land in different bands, and the expensive band
// must carry the FASTER threshold. Comparing a Birkin against its brand's
// overall median would flag every grail as overdue merely for being expensive.
const cheap = bandFor(model, 'Hermès', 1000);
const grail = bandFor(model, 'Hermès', 25000);
assert.notEqual(cheap.lo, grail.lo, 'a $1k piece and a $25k piece are not comparables');
assert.ok(grail.p75Days < cheap.p75Days, 'top band should clear faster in this fixture');

// A brand without enough history must be absent, not modelled from noise.
const thin = buildClearingModel(rows('Obscure', 500, 40, MIN_BAND_COMPS * 5 - 1));
assert.equal(thin.byBrand['Obscure'], undefined, 'a thin brand must be skipped entirely');
assert.equal(bandFor(thin, 'Obscure', 500), null, 'and must yield no band');

// Impossible clearing times are data errors, not six-year listings.
const dirty = buildClearingModel([...sold, ...rows('Hermès', 25000, 5000, 50), ...rows('Hermès', 1000, -3, 50)]);
assert.ok(dirty.byBrand['Hermès'].bands.every(b => b.p75Days < 2000), 'absurd durations must be dropped');

// --- overdue detection -----------------------------------------------------

const today = '2026-10-07';
const live = {
  date: today,
  brands: {
    'Hermès': {
      'fresh':     { l: '2026-09-20', p: 25000 },            // 17d, well inside
      'overdue':   { l: '2025-10-07', p: 25000 },            // 365d, far past
      'borderline':{ l: '2026-08-20', p: 25000 },            // 48d vs 30 p75 -> 1.6x
      'nodate':    { p: 25000 },                             // unusable, must not throw
      'nothisbrand': { l: '2024-01-01', p: 0 },              // no price
    },
    'Obscure': { 'x': { l: '2020-01-01', p: 500 } },         // unmodelled brand
  }
};
const found = findOverdue(live, model, today);
const skus = found.map(f => f.sku);
assert.ok(skus.includes('overdue'), 'a 365-day-old grail must be flagged');
assert.ok(!skus.includes('fresh'), 'a 17-day-old listing must not be');
assert.ok(!skus.includes('nodate'), 'a listing with no date must be skipped, not guessed');
assert.ok(!skus.includes('x'), 'an unmodelled brand must never be scored');
// Pins OVERDUE_FACTOR itself: 48 days against a 30-day p75 is 1.6x, just over
// the 1.5x line. If the factor is ever retuned this is the test that notices.
assert.ok(skus.includes('borderline'), 'a listing at 1.6x the band p75 must be flagged');

assert.deepEqual(found.map(f => f.overdueRatio), [...found.map(f => f.overdueRatio)].sort((a, b) => b - a),
  'results must be sorted by how overdue they are');

// `listed` is Fashionphile's own date and predates our log; `firstSeen` is only
// when we started looking. Using firstSeen would reset the clock on every item
// that was already old when tracking began.
const bothDates = findOverdue({ date: today, brands: { 'Hermès': { s: { l: '2025-10-07', f: '2026-10-01', p: 25000 } } } }, model, today);
assert.equal(bothDates.length, 1, 'should use the listing date, not when we first saw it');
assert.ok(bothDates[0].ageDays > 300, `expected age from listed date, got ${bothDates[0].ageDays}`);

// --- enrichment ------------------------------------------------------------

// A SKU-shaped query can match another product's description. Taking that hit
// would attach the wrong title, URL and price to a real listing.
const wrongHit = async () => ({ ok: true, json: async () => ({ hits: [{ sku: '999', handle: 'other', title: 'Not It', price: 1 }] }) });
const [item] = await enrichOverdue([{ sku: '123', price: 100 }], { fetchImpl: wrongHit });
assert.equal(item.title, undefined, 'a mismatched SKU must not be attached');

const rightHit = async () => ({ ok: true, json: async () => ({ hits: [{ sku: '123', handle: 'a-bag-123', title: 'A Bag', price: 80 }] }) });
const [ok] = await enrichOverdue([{ sku: '123', price: 100 }], { fetchImpl: rightHit });
assert.equal(ok.url, 'https://www.fashionphile.com/products/a-bag-123');
assert.equal(ok.markdownPct, 20, 'a cut from 100 to 80 is 20%');

// Enrichment is best effort: the list must survive the network failing.
const boom = async () => { throw new Error('network down'); };
const [survived] = await enrichOverdue([{ sku: '123', price: 100, ageDays: 400 }], { fetchImpl: boom });
assert.equal(survived.ageDays, 400, 'a failed lookup must leave the row intact');

// --- three retailers, three models ----------------------------------------
//
// The models must never be pooled. Rebag's Hermès sits at roughly a third of
// Fashionphile's price level and the two clear at different speeds, so a shared
// baseline would call one shop's whole stock overdue and the other's
// permanently fresh. This pins that they are built separately.
{
  const fast = buildClearingModel(rows('Hermès', 20000, 20, 200));   // clears in 20 days
  const slow = buildClearingModel(rows('Hermès', 20000, 90, 200));   // clears in 90
  const live = { date: today, brands: { 'Hermès': { a: { l: '2026-07-07', p: 20000 } } } };  // ~92 days old
  assert.equal(findOverdue(live, fast, today).length, 1, 'overdue against a fast-clearing shop');
  assert.equal(findOverdue(live, slow, today).length, 0, 'the same age is not overdue against a slow one');
}

// A row carries the source it came from, so two shops never blur together.
{
  const m = buildClearingModel(rows('Hermès', 20000, 20, 200));
  const [it] = findOverdue({ date: today, brands: { 'Hermès': { a: { l: '2025-01-01', p: 20000 } } } }, m, today, { source: 'rebag' });
  assert.equal(it.source, 'rebag');
}

// --- store rows resolve from state, with no network call -------------------

// The handle is the listing's slug, so it yields both the link and a readable
// name; storing a title as well would be a second copy of the same words.
assert.equal(titleFromHandle('handbags-hermes-birkin-handbag-light-ostrich-with-gold-hardware-254648821'),
  'Hermes Birkin Handbag Light Ostrich With Gold Hardware');
assert.equal(titleFromHandle('z158804-hermes-gold-togo-birkin-25-ghw'), 'Hermes Gold Togo Birkin 25 Ghw');
assert.equal(titleFromHandle(null), null);

// Passed a brand, the title drops it so the caller can prepend it exactly once.
// Every case below is a real handle that produced a wrong title before.
{
  const t = (h, b) => titleFromHandle(h, b);

  // A size fused to the sku: strip the digits, keep the size. Size is the one
  // word on a Rebag handle worth keeping, since it tells a Birkin 25 from a 30.
  assert.equal(t('handbags-hermes-picotin-lock-bag-tressage-epsom-pm3677833', 'Hermès'),
    'Picotin Lock Bag Tressage Epsom PM', 'size survives, sku does not');

  // The brand must not come back in the title, or the caller says it twice.
  assert.equal(t('z147075-louis-vuitton-x-tm-black-taurillon-capucines-mm', 'Louis Vuitton'),
    'X TM Black Taurillon Capucines MM');

  // Cut to the FIRST mention, never the last: "Clash de Cartier" is the model,
  // and cutting to the last one left a bare "Bracelet".
  assert.equal(t('156589-cartier-yellow-gold-medium-model-clash-de-cartier-bracelet', 'Cartier'),
    'Yellow Gold Medium Model Clash De Cartier Bracelet');

  // Rebag repeats the brand after a gender word on 478 handles.
  assert.equal(t('apparel-the-row-womens-the-row-utan-blue-wrap-coat-144188164', 'The Row'),
    'Utan Blue Wrap Coat');

  // Same, through an alias: Dior is written christian-dior here. The longest
  // alias has to win, or matching 'dior-' inside it leaves "Christian" behind.
  assert.equal(t('apparel-christian-dior-womens-christian-dior-sleeveless-denim-vest-in-pink-cotton-144187971', 'Dior'),
    'Sleeveless Denim Vest In Pink Cotton');

  // "on" is a word, "19" is a model number, and the brand recurring inside the
  // model name stays. This read "Chanel 19 Wallet ON Chain" before.
  assert.equal(t('152912-chanel-black-quilted-lambskin-chanel-19-wallet-on-chain', 'Chanel'),
    'Black Quilted Lambskin Chanel 19 Wallet On Chain');

  // A department Rebag also uses as the product word: the prefix goes, the
  // product word stays. Fourteen departments were missing from the old list.
  assert.equal(t('earrings-hermes-earrings-silver-tone-metal-1449517', 'Hermès'),
    'Earrings Silver Tone Metal');

  // A handle carrying no description beyond its department must not yield an
  // empty title; enrichFromState falls back to the bare brand.
  assert.equal(t('ring-hermes-ring-144103199', 'Hermès'), 'Ring');
  assert.equal(t('bracelet-hermes-bracelet-14472348', 'Hermès'), 'Bracelet');

  // A handle that ends on the brand itself. None exist today, but the cut used
  // to miss this shape and fall through to the department strip, handing back
  // "Hermes" for the caller to prepend to, which read "Hermès Hermes".
  assert.equal(t('bracelet-hermes-14472348', 'Hermès'), null, 'nothing follows the brand');
  const [bare] = enrichFromState([
    { source: 'rebag', brand: 'Hermès', handle: 'bracelet-hermes-14472348', price: 1000 },
  ]);
  assert.equal(bare.title, 'Hermès', 'and the row falls back to the brand alone, said once');
}

{
  const [a, b] = enrichFromState([
    { source: 'rebag', brand: 'Hermès', handle: 'handbags-hermes-birkin-25-254648821', price: 20000, currentPrice: 17000 },
    { source: 'mygemma', brand: 'Chanel', handle: 'z1-chanel-classic-flap', price: 8000, currentPrice: null }
  ]);
  assert.equal(a.url, 'https://shop.rebag.com/products/handbags-hermes-birkin-25-254648821');
  assert.ok(a.title.startsWith('Hermès '), 'the brand leads the title, since the slug may not carry it');
  assert.equal(a.markdownPct, 15, 'a cut from 20,000 to 17,000 is 15%');
  assert.equal(b.url, 'https://mygemma.com/products/z1-chanel-classic-flap');
  assert.equal(b.markdownPct, undefined, 'no current price means no markdown claimed');
}

// An unknown source must not get a guessed URL.
assert.equal(enrichFromState([{ source: 'nowhere', brand: 'X', handle: 'h', price: 1 }])[0].url, undefined);

// --- the handle must be backfilled, not only written on arrival ----------
//
// Writing it only for new items left 97% of live stock without one on the first
// real run, because nearly everything live was already in state from before the
// field existed. An item listed in October would never have gained a handle, so
// its overdue row could never be clicked.
{
  const { diffLive } = await import('../src/lib/sellthrough.mjs');
  const prev = { date: '2026-12-09', capturedAt: '2026-12-09T12:00:00Z',
    brands: { T: { old: { f: '2026-10-01', l: '2026-09-01', p: 100 } } } };
  const caps = [{ brand: 'T', live: 1, skus: [{ sku: 'old', price: 90, listed: '2026-09-01', handle: 'a-bag-123' }] }];
  const r = diffLive(prev, caps, '2026-12-10', new Map(), new Date('2026-12-10T12:00:00Z'));
  const rec = r.nextState.brands.T.old;
  assert.equal(rec.h, 'a-bag-123', 'an item already in state must gain the handle');
  assert.equal(rec.p, 100, 'the first price we saw must survive the backfill');
  assert.equal(rec.c, 90, "and today's lower ask is recorded beside it");

  // Back to the original price: the markdown must clear, not linger.
  const back = diffLive(r.nextState, [{ brand: 'T', live: 1, skus: [{ sku: 'old', price: 100, listed: '2026-09-01', handle: 'a-bag-123' }] }],
    '2026-12-11', new Map(), new Date('2026-12-11T12:00:00Z'));
  assert.equal(back.nextState.brands.T.old.c, undefined, 'a price back at its first level is not a markdown');
}

console.log('[test] clearing: per-source models, bands, overdue detection and state enrichment passed');
