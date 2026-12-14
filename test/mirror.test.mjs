// Covers scrapeMirror, which had no tests. Two faults it now pins:
// listings carrying no price were published as costing zero (15 of 24 live
// listings, 58% of mirror-inventory-priced.csv), and the upstream write stamps
// were discarded, so 76 days of frozen data could not be told apart from a
// dormant business without asking someone.
import assert from 'node:assert/strict';
import { scrapeMirror } from '../scripts/scrape.mjs';

let n = 0;
const ok = (name, fn) => { fn(); n++; };
const okAsync = async (name, fn) => { await fn(); n++; };

// Answers either endpoint from fixtures, so nothing here touches the network.
const api = (hunt, products) => async (url) => ({
  ok: true,
  json: async () => (url.endsWith('/api/hunt') ? hunt : products)
});

const huntRec = (brand, requestCount, updatedAt) => ({
  brand, title: `${brand} bag`, requestCount, color: null, categoryTags: ['handbag'],
  createdAt: '2026-05-01T00:00:00.000Z', updatedAt
});
const prodRec = (brand, price, updatedAt) => ({
  brand, title: `${brand} item`, price, categoryTags: ['handbag'],
  createdAt: '2026-05-01T00:00:00.000Z', updatedAt
});

await okAsync('a listing with no price is not priced inventory', async () => {
  const m = await scrapeMirror(api(
    [huntRec('Chanel', 5, '2026-09-05T00:00:00.000Z')],
    [prodRec('Chanel', 1700, '2026-09-29T00:00:00.000Z'),
     prodRec('Rolex', 0, '2026-09-01T00:00:00.000Z'),
     prodRec('Cartier', 0, '2026-09-01T00:00:00.000Z')]
  ));
  assert.equal(m.inventoryPriced.length, 1, 'only the genuinely priced listing');
  assert.equal(m.inventoryPriced[0].brand, 'Chanel');
  assert.ok(!m.inventoryPriced.some(p => p.price === 0), 'no zero ever reaches the export');
  // The count is what keeps the drop from reading as lost inventory.
  assert.equal(m.inventoryUnpriced, 2);
});

await okAsync('the supply mix still counts every listing, priced or not', async () => {
  const m = await scrapeMirror(api(
    [huntRec('Chanel', 5, '2026-09-05T00:00:00.000Z')],
    [prodRec('Chanel', 1700, '2026-09-29T00:00:00.000Z'),
     prodRec('Rolex', 0, '2026-09-01T00:00:00.000Z'),
     prodRec('Rolex', 0, '2026-09-01T00:00:00.000Z')]
  ));
  const rolex = m.inventoryCounts.find(c => c.brand === 'Rolex');
  assert.equal(rolex.count, 2, 'an unpriced listing is still a listing the sourcers carry');
  assert.equal(m.inventoryCounts.reduce((s, c) => s + c.count, 0), 3);
});

await okAsync('lastWrite is the newest stamp across both endpoints', async () => {
  const m = await scrapeMirror(api(
    [huntRec('Chanel', 5, '2026-09-05T00:00:00.000Z')],
    [prodRec('Chanel', 1700, '2026-09-29T19:35:13.208Z'),
     prodRec('Hermès', 2200, '2026-06-26T19:35:35.731Z')]
  ));
  assert.equal(m.lastWrite, '2026-09-29T19:35:13.208Z');
});

await okAsync('lastWrite prefers a hunt stamp when hunt is the newer side', async () => {
  const m = await scrapeMirror(api(
    [huntRec('Chanel', 5, '2026-12-01T00:00:00.000Z')],
    [prodRec('Chanel', 1700, '2026-09-29T19:35:13.208Z')]
  ));
  assert.equal(m.lastWrite, '2026-12-01T00:00:00.000Z',
    'a new request is upstream activity even when no product moved');
});

await okAsync('every listing being unpriced is a pricing story, not an empty API', async () => {
  const m = await scrapeMirror(api(
    [], [prodRec('Rolex', 0, '2026-09-01T00:00:00.000Z')]
  ));
  assert.equal(m.status, 'ok', 'the API answered, so this is not "no data"');
  assert.equal(m.inventoryPriced.length, 0);
  assert.equal(m.inventoryUnpriced, 1);
});

await okAsync('a genuinely empty API still throws, so yesterday gets carried', async () => {
  await assert.rejects(() => scrapeMirror(api([], [])), /returned no data/);
});

await okAsync('a null or negative price counts as unpriced, not as a price', async () => {
  const m = await scrapeMirror(api(
    [huntRec('Chanel', 5, '2026-09-05T00:00:00.000Z')],
    [prodRec('Chanel', null, '2026-09-01T00:00:00.000Z'),
     prodRec('Hermès', -5, '2026-09-01T00:00:00.000Z'),
     prodRec('Dior', 1200, '2026-09-01T00:00:00.000Z')]
  ));
  assert.equal(m.inventoryPriced.length, 1);
  assert.equal(m.inventoryPriced[0].brand, 'Dior');
  assert.equal(m.inventoryUnpriced, 2);
});

console.log(`[test] mirror: unpriced listings excluded and counted, supply mix intact, upstream write stamp passed (${n} checks)`);
