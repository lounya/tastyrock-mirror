import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PAGE_LIMIT,
  SITEMAP_LIMIT,
  isSafeAppid,
  sanitizeItem,
  fetchGamesList,
  fetchGameCatalog,
  fetchSitemapNames,
  assertMatchesSitemap,
  fetchGamePrices,
} from '../scripts/lib/api.mjs';

const BASE = 'https://tastyrock.example';

function makeClient(handler) {
  const calls = [];
  return {
    calls,
    async getJson(url, options) {
      calls.push({ url: new URL(url), options });
      return handler(new URL(url), options);
    },
  };
}

test('isSafeAppid accepts only positive safe integers', () => {
  assert.equal(isSafeAppid(730), true);
  assert.equal(isSafeAppid(1), true);
  assert.equal(isSafeAppid(0), false);
  assert.equal(isSafeAppid(-1), false);
  assert.equal(isSafeAppid(1.5), false);
  assert.equal(isSafeAppid('730'), false);
  assert.equal(isSafeAppid(Number.MAX_SAFE_INTEGER + 1), false);
  assert.equal(isSafeAppid(Number.MAX_SAFE_INTEGER), true);
});

test('sanitizeItem removes price-like keys and keeps unknown fields', () => {
  const input = {
    appid: 570,
    market_hash_name: 'Blood Chaser',
    name: 'Blood Chaser',
    price_cents: 289,
    seller_price_cents_min: 300,
    price_currency: 'USD',
    volume: 137,
    sellers: 0,
    updated_at: 1797689036,
    future_field: { nested: true },
  };
  const result = sanitizeItem(input);
  assert.deepEqual(result, {
    appid: 570,
    market_hash_name: 'Blood Chaser',
    name: 'Blood Chaser',
    volume: 137,
    sellers: 0,
    updated_at: 1797689036,
    future_field: { nested: true },
  });
  assert.equal(input.price_cents, 289);
});

test('fetchGamesList returns appids in order with source metadata and dedupes', async () => {
  const client = makeClient((url) => {
    assert.equal(url.pathname, '/api/public/catalog/games');
    return {
      notice: 'partnership',
      games: [
        { appid: 730, items: 10, updated_at: 111 },
        { appid: 570, items: 20, updated_at: 222 },
        { appid: 730, items: 999, updated_at: 999 },
        { appid: 440 },
      ],
    };
  });
  const games = await fetchGamesList(client, { baseUrl: BASE });
  assert.deepEqual(games, [
    { appid: 730, items: 10, updated_at: 111 },
    { appid: 570, items: 20, updated_at: 222 },
    { appid: 440, items: null, updated_at: null },
  ]);
  assert.equal(client.calls[0].options, undefined);
});

test('fetchGamesList rejects empty, malformed, and invalid entries', async () => {
  const payloads = [
    {},
    { games: [] },
    { games: 'nope' },
    { games: null },
    { games: [{}] },
    { games: [{ appid: 0 }] },
    { games: [{ appid: -1 }] },
    { games: [{ appid: 1.5 }] },
    { games: [{ appid: '730' }] },
    { games: [{ appid: 9007199254740992 }] },
    { games: [{ appid: 730, items: -1 }] },
    { games: [{ appid: 730, items: 1.5 }] },
    { games: [{ appid: 730, updated_at: 'yesterday' }] },
  ];
  for (const payload of payloads) {
    const client = makeClient(() => payload);
    await assert.rejects(
      fetchGamesList(client, { baseUrl: BASE }),
      /games|appid|items|updated_at/i,
      JSON.stringify(payload),
    );
  }
});

test('fetchGamesList allows null optional fields', async () => {
  const client = makeClient(() => ({
    games: [{ appid: 730, items: null, updated_at: null }],
  }));
  assert.deepEqual(await fetchGamesList(client, { baseUrl: BASE }), [
    { appid: 730, items: null, updated_at: null },
  ]);
});

test('fetchGameCatalog pages by returned count, sorts, and strips price fields', async () => {
  const all = [
    { appid: 570, market_hash_name: 'Zeta', name: 'Zeta', price_cents: 2, seller_price_cents_min: 3, extra: 'x' },
    { appid: 570, market_hash_name: 'Alpha', name: 'Alpha', price_cents: 1 },
    { appid: 570, market_hash_name: 'Middle', name: 'Middle', price_cents: 3 },
  ];
  const client = makeClient((url) => {
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    assert.equal(url.pathname, '/api/public/catalog');
    assert.equal(url.searchParams.get('appid'), '570');
    assert.equal(url.searchParams.get('sort'), 'name');
    assert.equal(limit, PAGE_LIMIT);
    return { appid: 570, items: all.slice(offset, offset + 2), limit, offset, total: all.length };
  });
  const items = await fetchGameCatalog(client, 570, { baseUrl: BASE });
  assert.deepEqual(items.map((item) => item.market_hash_name), ['Alpha', 'Middle', 'Zeta']);
  assert.ok(items.every((item) => !('price_cents' in item) && !('seller_price_cents_min' in item)));
  assert.equal(items.find((item) => item.market_hash_name === 'Zeta').extra, 'x');
  assert.deepEqual(
    client.calls.map((call) => call.url.searchParams.get('offset')),
    ['0', '2'],
  );
});

test('fetchGameCatalog accepts an empty catalog with total 0', async () => {
  const client = makeClient(() => ({ appid: 730, items: [], total: 0, limit: 100, offset: 0 }));
  assert.deepEqual(await fetchGameCatalog(client, 730, { baseUrl: BASE }), []);
});

test('fetchGameCatalog rejects duplicates, wrong appids, gaps, and mismatched totals', async () => {
  const cases = [
    {
      name: 'duplicate',
      handler: (url) => ({
        appid: 570,
        items: [
          { appid: 570, market_hash_name: 'A' },
          { appid: 570, market_hash_name: 'A' },
        ],
        total: 2,
      }),
      error: /duplicate/i,
    },
    {
      name: 'wrong appid',
      handler: () => ({
        appid: 570,
        items: [{ appid: 730, market_hash_name: 'A' }],
        total: 1,
      }),
      error: /appid/i,
    },
    {
      name: 'missing name',
      handler: () => ({
        appid: 570,
        items: [{ appid: 570, market_hash_name: '' }],
        total: 1,
      }),
      error: /market_hash_name/i,
    },
    {
      name: 'empty page before total',
      handler: (url) => ({
        appid: 570,
        items: Number(url.searchParams.get('offset')) === 0
          ? [{ appid: 570, market_hash_name: 'A' }]
          : [],
        total: 2,
      }),
      error: /incomplete catalog/i,
    },
    {
      name: 'total shrinks',
      handler: (url) => {
        const offset = Number(url.searchParams.get('offset'));
        return {
          appid: 570,
          items: offset === 0 ? [{ appid: 570, market_hash_name: 'A' }] : [],
          total: offset === 0 ? 3 : 2,
        };
      },
      error: /total changed/i,
    },
    {
      name: 'too many items',
      handler: () => ({
        appid: 570,
        items: [
          { appid: 570, market_hash_name: 'A' },
          { appid: 570, market_hash_name: 'B' },
        ],
        total: 1,
      }),
      error: /incomplete catalog/i,
    },
  ];

  for (const testCase of cases) {
    const client = makeClient((url) => testCase.handler(url));
    await assert.rejects(
      fetchGameCatalog(client, 570, { baseUrl: BASE }),
      testCase.error,
      testCase.name,
    );
  }
});

test('fetchSitemapNames paginates with limit 10000 and returns names in source order', async () => {
  const names = ['Alpha', 'Beta', 'Gamma'];
  const client = makeClient((url) => {
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    assert.equal(url.pathname, '/api/public/sitemap/catalog');
    assert.equal(url.searchParams.get('appid'), '570');
    assert.equal(limit, SITEMAP_LIMIT);
    return {
      appid: 570,
      items: names.slice(offset, offset + 2).map((name) => ({ market_hash_name: name, updated_at: 1 })),
      limit,
      offset,
      total: names.length,
    };
  });
  assert.deepEqual(await fetchSitemapNames(client, 570, { baseUrl: BASE }), names);
  assert.deepEqual(client.calls.map((call) => call.url.searchParams.get('offset')), ['0', '2']);
});

test('fetchSitemapNames rejects duplicates, gaps, and count mismatches', async () => {
  await assert.rejects(
    fetchSitemapNames(
      makeClient(() => ({
        items: [
          { market_hash_name: 'A' },
          { market_hash_name: 'A' },
        ],
        total: 2,
      })),
      570,
      { baseUrl: BASE },
    ),
    /duplicate/i,
  );
  await assert.rejects(
    fetchSitemapNames(
      makeClient((url) => ({
        items: Number(url.searchParams.get('offset')) === 0 ? [{ market_hash_name: 'A' }] : [],
        total: 2,
      })),
      570,
      { baseUrl: BASE },
    ),
    /incomplete sitemap/i,
  );
  await assert.rejects(
    fetchSitemapNames(
      makeClient(() => ({ items: [], total: 1 })),
      570,
      { baseUrl: BASE },
    ),
    /incomplete sitemap/i,
  );
});

test('assertMatchesSitemap accepts equal sets and rejects missing or extra names', () => {
  const items = [{ market_hash_name: 'A' }, { market_hash_name: 'B' }];
  assert.doesNotThrow(() => assertMatchesSitemap(items, ['B', 'A']));
  assert.doesNotThrow(() => assertMatchesSitemap(['A', 'B'], ['A', 'B']));
  assert.throws(() => assertMatchesSitemap(items, ['A', 'B', 'C']), /missing from catalog/i);
  assert.throws(() => assertMatchesSitemap(items, ['A']), /not in sitemap/i);
});

test('fetchGamePrices keeps fields, drops notice, sorts, and records fetched_at', async () => {
  const payload = {
    notice: 'partnership line',
    appid: 252490,
    currency: 'USD',
    generated_at: 12345,
    count: 2,
    future_top: { a: 1 },
    items: [
      { market_hash_name: 'B', price_cents: 20, volume: 1, updated_at: 8 },
      { market_hash_name: 'A', price_cents: 10, volume: 5, updated_at: 9 },
    ],
  };
  const client = makeClient((url, options) => {
    assert.equal(url.pathname, '/api/public/prices/252490');
    assert.deepEqual(options, { kind: 'price' });
    return payload;
  });
  const result = await fetchGamePrices(client, 252490, {
    baseUrl: BASE,
    now: () => Date.UTC(2026, 11, 19, 18, 35, 12),
  });
  assert.equal(result.appid, 252490);
  assert.equal(result.fetched_at, '2026-12-19T18:35:12.000Z');
  assert.deepEqual(result.source_fields, {
    appid: 252490,
    currency: 'USD',
    generated_at: 12345,
    count: 2,
    future_top: { a: 1 },
  });
  assert.equal('notice' in result.source_fields, false);
  assert.equal('items' in result.source_fields, false);
  assert.deepEqual(result.items.map((item) => item.market_hash_name), ['A', 'B']);
  assert.deepEqual(result.items[0], {
    market_hash_name: 'A',
    price_cents: 10,
    volume: 5,
    updated_at: 9,
  });
});

test('fetchGamePrices rejects invalid payloads', async () => {
  const base = {
    appid: 570,
    currency: 'USD',
    count: 1,
    items: [{ market_hash_name: 'A' }],
  };
  const cases = [
    { payload: { ...base, appid: 730 }, error: /appid/i },
    { payload: { ...base, currency: 'EUR' }, error: /USD/ },
    { payload: { ...base, count: 2 }, error: /count/i },
    { payload: { ...base, items: 'nope' }, error: /items/i },
    { payload: { ...base, items: [{ market_hash_name: '' }] }, error: /market_hash_name/i },
    {
      payload: { ...base, count: 2, items: [{ market_hash_name: 'A' }, { market_hash_name: 'A' }] },
      error: /duplicate/i,
    },
    { payload: [], error: /object/i },
  ];
  for (const testCase of cases) {
    await assert.rejects(
      fetchGamePrices(makeClient(() => testCase.payload), 570, { baseUrl: BASE }),
      testCase.error,
    );
  }
});
