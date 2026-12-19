import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PAGE_LIMIT,
  PAGE_OVERLAP,
  isSafeAppid,
  sanitizeItem,
  fetchGamesList,
  fetchGameCatalog,
  fetchCatalogItemByName,
  fetchCatalogForGame,
  CatalogItemNotFoundError,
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

test('fetchGameCatalog rejects duplicates within a page, wrong appids, gaps, and impossible pages', async () => {
  const cases = [
    {
      name: 'duplicate in one page',
      handler: () => ({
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

test('fetchGameCatalog tolerates live total drift with overlapping pages', async () => {
  const initial = Array.from({ length: 210 }, (_, index) => `Item-${String(index).padStart(3, '0')}`);
  const items = [...initial];
  const client = makeClient((url) => {
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    if (offset === PAGE_LIMIT - PAGE_OVERLAP) {
      items.splice(5, 1);
      items.push('Item-ZZZ');
    }
    return {
      appid: 570,
      items: items.slice(offset, offset + limit).map((name) => ({ appid: 570, market_hash_name: name })),
      limit,
      offset,
      total: items.length,
    };
  });

  const result = await fetchGameCatalog(client, 570, { baseUrl: BASE });
  const names = result.map((item) => item.market_hash_name);
  assert.equal(names.length, initial.length + 1);
  for (const name of initial) assert.ok(names.includes(name), name);
  assert.ok(names.includes('Item-ZZZ'));
  assert.deepEqual(
    client.calls.map((call) => call.url.searchParams.get('offset')),
    ['0', String(PAGE_LIMIT - PAGE_OVERLAP), String(2 * (PAGE_LIMIT - PAGE_OVERLAP))],
  );
});

test('fetchGameCatalog stops cleanly when total shrinks below the next offset', async () => {
  const items = Array.from({ length: 205 }, (_, index) => `Item-${String(index).padStart(3, '0')}`);
  const client = makeClient((url) => {
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    if (offset === PAGE_LIMIT - PAGE_OVERLAP) items.length = 140;
    return {
      appid: 570,
      items: items.slice(offset, offset + limit).map((name) => ({ appid: 570, market_hash_name: name })),
      limit,
      offset,
      total: items.length,
    };
  });

  const result = await fetchGameCatalog(client, 570, { baseUrl: BASE });
  assert.equal(result.length, 140);
  assert.deepEqual(
    client.calls.map((call) => call.url.searchParams.get('offset')),
    ['0', String(PAGE_LIMIT - PAGE_OVERLAP)],
  );
});

test('fetchCatalogItemByName searches a 100-char q prefix, paginates matches, and strips price fields', async () => {
  const longName = `X-${'y'.repeat(140)}`;
  const query = longName.slice(0, 100);
  const matches = Array.from({ length: 105 }, (_, index) => ({
    appid: 570,
    market_hash_name: `Match-${String(index).padStart(3, '0')}`,
    price_cents: 1,
  }));
  matches.push({
    appid: 570,
    market_hash_name: longName,
    name: 'Long item',
    price_cents: 5,
    seller_price_cents_min: 6,
    extra: 'kept',
  });
  const client = makeClient((url) => {
    assert.equal(url.pathname, '/api/public/catalog');
    assert.equal(url.searchParams.get('appid'), '570');
    assert.equal(url.searchParams.get('sort'), 'name');
    assert.equal(url.searchParams.get('q'), query);
    assert.equal(url.searchParams.get('limit'), String(PAGE_LIMIT));
    const offset = Number(url.searchParams.get('offset'));
    return {
      appid: 570,
      items: matches.slice(offset, offset + PAGE_LIMIT),
      limit: PAGE_LIMIT,
      offset,
      total: matches.length,
    };
  });

  const item = await fetchCatalogItemByName(client, 570, longName, { baseUrl: BASE });
  assert.equal(item.market_hash_name, longName);
  assert.equal(item.extra, 'kept');
  assert.equal('price_cents' in item, false);
  assert.equal('seller_price_cents_min' in item, false);
  assert.deepEqual(
    client.calls.map((call) => call.url.searchParams.get('offset')),
    ['0', String(PAGE_LIMIT - PAGE_OVERLAP)],
  );
});

test('fetchCatalogItemByName throws a typed not-found error', async () => {
  const client = makeClient(() => ({ appid: 570, items: [], limit: PAGE_LIMIT, offset: 0, total: 0 }));
  await assert.rejects(
    fetchCatalogItemByName(client, 570, 'Missing', { baseUrl: BASE }),
    (error) => error instanceof CatalogItemNotFoundError && /not found/i.test(error.message),
  );
});

test('fetchCatalogForGame reconciles a drifted crawl with an atomic price name set', async () => {
  const crawled = [
    { appid: 570, market_hash_name: 'B', name: 'Bee', price_cents: 2, volume: 4 },
    { appid: 570, market_hash_name: 'EXTRA', name: 'Extra', price_cents: 3 },
  ];
  const searched = [
    { appid: 570, market_hash_name: 'A', name: 'Ay', price_cents: 1, volume: 7 },
  ];
  let priceCalls = 0;
  const client = makeClient((url, options) => {
    if (url.pathname === '/api/public/catalog') {
      const q = url.searchParams.get('q');
      const items = q === null ? crawled : searched;
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      return {
        appid: 570,
        items: items.slice(offset, offset + limit),
        limit,
        offset,
        total: items.length,
      };
    }
    if (url.pathname === '/api/public/prices/570') {
      priceCalls += 1;
      assert.deepEqual(options, { kind: 'price' });
      return {
        appid: 570,
        currency: 'USD',
        generated_at: 1,
        count: 2,
        items: [
          { market_hash_name: 'A', price_cents: 10, updated_at: 1 },
          { market_hash_name: 'B', price_cents: 20, updated_at: 1 },
        ],
      };
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });

  const items = await fetchCatalogForGame(client, 570, {
    baseUrl: BASE,
    now: () => 1_700_000_000_000,
  });
  assert.deepEqual(items.map((item) => item.market_hash_name), ['A', 'B']);
  assert.equal(items.find((item) => item.market_hash_name === 'A').volume, 7);
  assert.ok(items.every((item) => !('price_cents' in item)));
  assert.equal(priceCalls, 1);
  assert.deepEqual(
    client.calls.map((call) => call.url.pathname),
    ['/api/public/catalog', '/api/public/prices/570', '/api/public/catalog'],
  );
});

test('fetchCatalogForGame refreshes the price target when a missing name vanished', async () => {
  let priceCalls = 0;
  const targets = [['A', 'GHOST'], ['A']];
  const client = makeClient((url) => {
    if (url.pathname === '/api/public/catalog') {
      const q = url.searchParams.get('q');
      const items = q === null ? [{ appid: 570, market_hash_name: 'A', name: 'A' }] : [];
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      return { appid: 570, items: items.slice(offset, offset + limit), limit, offset, total: items.length };
    }
    if (url.pathname === '/api/public/prices/570') {
      const names = targets[priceCalls++];
      return {
        appid: 570,
        currency: 'USD',
        generated_at: 1,
        count: names.length,
        items: names.map((market_hash_name) => ({ market_hash_name, updated_at: 1 })),
      };
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });

  const items = await fetchCatalogForGame(client, 570, {
    baseUrl: BASE,
    now: () => 1_700_000_000_000,
  });
  assert.deepEqual(items.map((item) => item.market_hash_name), ['A']);
  assert.equal(priceCalls, 2);
});

test('fetchCatalogForGame refuses an implausibly large q backfill', async () => {
  const targetNames = Array.from({ length: 201 }, (_, index) =>
    `Missing-${String(index).padStart(3, '0')}`);
  const client = makeClient((url) => {
    if (url.pathname === '/api/public/catalog') {
      assert.equal(url.searchParams.get('q'), null);
      return { appid: 570, items: [], limit: PAGE_LIMIT, offset: 0, total: 0 };
    }
    if (url.pathname === '/api/public/prices/570') {
      return {
        appid: 570,
        currency: 'USD',
        generated_at: 1,
        count: targetNames.length,
        items: targetNames.map((market_hash_name) => ({ market_hash_name, updated_at: 1 })),
      };
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });

  await assert.rejects(
    fetchCatalogForGame(client, 570, { baseUrl: BASE, now: () => 1_700_000_000_000 }),
    /missing 201 of 201 target names/i,
  );
  assert.equal(client.calls.some((call) => call.url.searchParams.get('q') !== null), false);
});

test('fetchCatalogForGame fails when a name stays in the target but cannot be fetched', async () => {
  let priceCalls = 0;
  const client = makeClient((url) => {
    if (url.pathname === '/api/public/catalog') {
      const q = url.searchParams.get('q');
      const items = q === null ? [{ appid: 570, market_hash_name: 'A', name: 'A' }] : [];
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      return { appid: 570, items: items.slice(offset, offset + limit), limit, offset, total: items.length };
    }
    if (url.pathname === '/api/public/prices/570') {
      priceCalls += 1;
      return {
        appid: 570,
        currency: 'USD',
        generated_at: 1,
        count: 2,
        items: [
          { market_hash_name: 'A', updated_at: 1 },
          { market_hash_name: 'GHOST', updated_at: 1 },
        ],
      };
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });

  await assert.rejects(
    fetchCatalogForGame(client, 570, { baseUrl: BASE, now: () => 1_700_000_000_000 }),
    /not found/i,
  );
  assert.equal(priceCalls, 2);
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
