import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { resolveLimiterConfig, run } from '../scripts/refresh.mjs';
import {
  buildAsset,
  buildCatalogManifest,
  sha256Hex,
} from '../scripts/lib/output.mjs';
import { validateCatalogManifest, validatePricesManifest } from '../scripts/lib/manifest.mjs';

const API = 'https://tastyrock.example';
const SID = '20261219T183500Z-123';
const PREV = '20261219T182500Z-456';
const FIXED = Date.UTC(2026, 11, 19, 18, 35, 0);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pricePayload(appid, names) {
  return {
    appid,
    currency: 'USD',
    generated_at: 1,
    count: names.length,
    items: names.map((market_hash_name) => ({ market_hash_name, price_cents: 1, updated_at: 1 })),
  };
}

function apiFetch({ games, catalogs = {}, catalogTargets = {}, catalogSearches = {}, prices = {} }) {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.origin !== API) throw new Error(`unexpected origin ${parsed.origin}`);
    if (parsed.pathname === '/api/public/catalog/games') {
      return json({ notice: 'partnership', games });
    }
    if (parsed.pathname === '/api/public/catalog') {
      const appid = Number(parsed.searchParams.get('appid'));
      if (!(appid in catalogs)) throw new Error(`unexpected catalog request for ${appid}`);
      const offset = Number(parsed.searchParams.get('offset'));
      const limit = Number(parsed.searchParams.get('limit'));
      const q = parsed.searchParams.get('q');
      const source = q === null
        ? catalogs[appid]
        : (catalogSearches[appid] ?? catalogs[appid]).filter((item) =>
            item.market_hash_name.toLowerCase().includes(q.toLowerCase())
            || String(item.name ?? '').toLowerCase().includes(q.toLowerCase()));
      return json({
        appid,
        items: source.slice(offset, offset + limit),
        limit,
        offset,
        total: source.length,
      });
    }
    if (parsed.pathname.startsWith('/api/public/prices/')) {
      const appid = Number(parsed.pathname.split('/').pop());
      if (appid in prices) return json(prices[appid]);
      if (appid in catalogTargets) return json(pricePayload(appid, catalogTargets[appid]));
      if (appid in catalogs) {
        return json(pricePayload(appid, catalogs[appid].map((item) => item.market_hash_name)));
      }
      throw new Error(`unexpected prices request for ${appid}`);
    }
    throw new Error(`unexpected request ${parsed.pathname}`);
  };
}

function baseEnv(extra = {}) {
  return {
    TASTYROCK_BASE_URL: API,
    SNAPSHOT_ID: SID,
    ...extra,
  };
}

function previousCatalogManifest(games, { snapshotId = PREV, emptyAppids = [] } = {}) {
  const assets = {};
  const entries = [];
  for (const appid of games) {
    const empty = emptyAppids.includes(appid);
    const items = empty ? [] : [{ market_hash_name: `Item-${appid}`, appid }];
    const asset = buildAsset({ dataset: 'catalog', snapshotId, appid, items });
    assets[String(appid)] = asset;
    entries.push({
      appid,
      count: items.length,
      sourceItems: items.length,
      sourceUpdatedAt: 1,
    });
  }
  return buildCatalogManifest({
    snapshotId,
    fetchedAt: '2026-12-19T18:25:00.000Z',
    owner: 'lounya',
    repo: 'tastyrock-mirror',
    games: entries,
    assets,
  });
}

function fakeGithub({ previous = null, readError = null } = {}) {
  const calls = [];
  return {
    calls,
    async readManifest(branch) {
      calls.push({ name: 'readManifest', branch });
      if (readError) throw readError;
      return previous;
    },
    async ensureRelease(tag, body) {
      calls.push({ name: 'ensureRelease', tag, body });
      return 11;
    },
    async uploadAsset(id, fileName, bytes) {
      calls.push({ name: 'uploadAsset', id, fileName, bytes });
      return { id: 1, name: fileName, size: bytes.length };
    },
    async pushPointer(branch, content, message) {
      calls.push({ name: 'pushPointer', branch, content, message });
      return 'sha';
    },
    async listAssets(tag) {
      calls.push({ name: 'listAssets', tag });
      return [];
    },
    async deleteAsset(id) {
      calls.push({ name: 'deleteAsset', id });
    },
  };
}

function recordingFs() {
  const writes = [];
  return {
    writes,
    async mkdir(...args) {
      writes.push(['mkdir', ...args]);
    },
    async writeFile(...args) {
      writes.push(['writeFile', ...args]);
    },
  };
}

function advancingClock(start = FIXED) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
}

test('catalog local run writes sorted price-free gzip JSONL and a valid manifest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tastyrock-refresh-'));
  try {
    const fetchImpl = apiFetch({
      games: [{ appid: 570, items: 2, updated_at: 5 }],
      catalogs: {
        570: [
          { appid: 570, market_hash_name: 'B', name: 'B', price_cents: 2, seller_price_cents_min: 3, volume: 1 },
          { appid: 570, market_hash_name: 'A', name: 'A', price_cents: 1 },
        ],
      },
    });
    await run({
      dataset: 'catalog',
      env: baseEnv({ TASTYROCK_OUT_DIR: dir }),
      fetchImpl,
      sleep: async () => {},
      now: () => FIXED,
      log: () => {},
    });

    assert.deepEqual(await readdir(join(dir, 'catalog')), [
      `catalog-${SID}-570.jsonl.gz`,
      'manifest.json',
    ]);
    const raw = await readFile(join(dir, 'catalog', 'manifest.json'), 'utf8');
    assert.ok(raw.endsWith('\n'));
    const manifest = JSON.parse(raw);
    assert.equal(raw, `${JSON.stringify(manifest, null, 2)}\n`);
    validateCatalogManifest(manifest);
    assert.equal(
      manifest.games['570'].download_url,
      `https://github.com/lounya/tastyrock-mirror/releases/download/catalog/catalog-${SID}-570.jsonl.gz`,
    );
    assert.equal(manifest.games['570'].source_items, 2);
    assert.equal(manifest.games['570'].source_updated_at, 5);

    const bytes = await readFile(join(dir, 'catalog', manifest.games['570'].file));
    assert.equal(sha256Hex(bytes), manifest.games['570'].sha256);
    const lines = gunzipSync(bytes).toString('utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(lines.map((item) => item.market_hash_name), ['A', 'B']);
    assert.ok(lines.every((item) => !Object.keys(item).some((key) => /price/i.test(key))));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('prices local run derives the snapshot id and validates source fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tastyrock-refresh-'));
  try {
    const fetchImpl = apiFetch({
      games: [{ appid: 252490, items: 1, updated_at: 2 }],
      prices: {
        252490: {
          notice: 'partnership',
          appid: 252490,
          currency: 'USD',
          generated_at: 12345,
          count: 1,
          items: [{ market_hash_name: 'A', price_cents: 10, volume: 1, updated_at: 9 }],
        },
      },
    });
    await run({
      dataset: 'prices',
      env: baseEnv({ GITHUB_RUN_ID: '777', SNAPSHOT_ID: undefined, TASTYROCK_OUT_DIR: dir }),
      fetchImpl,
      sleep: async () => {},
      now: () => FIXED,
      log: () => {},
    });

    const expectedSid = '20261219T183500Z-777';
    assert.deepEqual(await readdir(join(dir, 'prices')), [
      'manifest.json',
      `prices-${expectedSid}-252490.jsonl.gz`,
    ]);
    const manifest = JSON.parse(await readFile(join(dir, 'prices', 'manifest.json'), 'utf8'));
    validatePricesManifest(manifest);
    assert.equal(manifest.snapshot_id, expectedSid);
    const entry = manifest.games['252490'];
    assert.deepEqual(entry.source_fields, {
      appid: 252490,
      currency: 'USD',
      generated_at: 12345,
      count: 1,
    });
    assert.equal(entry.fetched_at, '2026-12-19T18:35:00.000Z');
    assert.equal(entry.count, 1);
    const bytes = await readFile(join(dir, 'prices', entry.file));
    const lines = gunzipSync(bytes).toString('utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(lines, [{ market_hash_name: 'A', price_cents: 10, volume: 1, updated_at: 9 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('catalog run reconciles crawl drift with the atomic price name set', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tastyrock-refresh-'));
  try {
    const fetchImpl = apiFetch({
      games: [{ appid: 570, items: 3, updated_at: 5 }],
      catalogs: {
        570: [
          { appid: 570, market_hash_name: 'A', name: 'A' },
          { appid: 570, market_hash_name: 'B', name: 'B' },
          { appid: 570, market_hash_name: 'EXTRA', name: 'Extra' },
        ],
      },
      catalogTargets: { 570: ['A', 'C'] },
      catalogSearches: {
        570: [{ appid: 570, market_hash_name: 'C', name: 'C', price_cents: 9, volume: 2 }],
      },
    });
    await run({
      dataset: 'catalog',
      env: baseEnv({ TASTYROCK_OUT_DIR: dir }),
      fetchImpl,
      sleep: async () => {},
      now: () => FIXED,
      log: () => {},
    });

    const manifest = JSON.parse(await readFile(join(dir, 'catalog', 'manifest.json'), 'utf8'));
    assert.equal(manifest.games['570'].count, 2);
    const bytes = await readFile(join(dir, 'catalog', manifest.games['570'].file));
    const lines = gunzipSync(bytes).toString('utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(lines.map((item) => item.market_hash_name), ['A', 'C']);
    assert.equal(lines.find((item) => item.market_hash_name === 'C').volume, 2);
    assert.ok(lines.every((item) => !Object.keys(item).some((key) => /price/i.test(key))));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('publish run uses the injected github client and never writes local files', async () => {
  const fetchImpl = apiFetch({
    games: [{ appid: 570, items: 1, updated_at: 5 }],
    catalogs: { 570: [{ appid: 570, market_hash_name: 'A', name: 'A' }] },
  });
  const github = fakeGithub();
  const fs = {
    async mkdir() {
      throw new Error('local mkdir must not be called in publish mode');
    },
    async writeFile() {
      throw new Error('local writeFile must not be called in publish mode');
    },
  };
  await run({
    dataset: 'catalog',
    env: baseEnv({
      GITHUB_REPOSITORY: 'lounya/tastyrock-mirror',
      GITHUB_TOKEN: 'tok',
      TASTYROCK_OUT_DIR: '/tmp/should-not-be-written',
    }),
    fetchImpl,
    sleep: async () => {},
    now: () => FIXED,
    log: () => {},
    publish: true,
    github,
    fs,
  });

  assert.deepEqual(
    github.calls.map((call) => call.name),
    ['readManifest', 'ensureRelease', 'uploadAsset', 'pushPointer', 'listAssets'],
  );
  assert.equal(github.calls[0].branch, 'catalog-live');
  assert.equal(github.calls[1].tag, 'catalog');
  assert.equal(github.calls[2].fileName, `catalog-${SID}-570.jsonl.gz`);
  assert.equal(github.calls[3].branch, 'catalog-live');
  const pushed = JSON.parse(github.calls[3].content);
  validateCatalogManifest(pushed);
});

test('missing previously published game throws unless ALLOW_GAME_REMOVAL=1', async () => {
  const previous = previousCatalogManifest([570, 730]);
  const fetchImpl = apiFetch({
    games: [{ appid: 570, items: 1, updated_at: 5 }],
    catalogs: { 570: [{ appid: 570, market_hash_name: 'A', name: 'A' }] },
  });
  const github = fakeGithub({ previous });
  const common = {
    dataset: 'catalog',
    fetchImpl,
    sleep: async () => {},
    now: () => FIXED,
    log: () => {},
    publish: true,
    github,
    fs: recordingFs(),
  };

  await assert.rejects(
    run({
      ...common,
      env: baseEnv({ GITHUB_REPOSITORY: 'lounya/tastyrock-mirror', GITHUB_TOKEN: 'tok' }),
    }),
    /730/,
  );
  assert.deepEqual(
    github.calls.map((call) => call.name),
    ['readManifest'],
  );

  const allowing = fakeGithub({ previous });
  await run({
    ...common,
    github: allowing,
    env: baseEnv({
      GITHUB_REPOSITORY: 'lounya/tastyrock-mirror',
      GITHUB_TOKEN: 'tok',
      ALLOW_GAME_REMOVAL: '1',
    }),
  });
  assert.ok(allowing.calls.some((call) => call.name === 'uploadAsset'));
  assert.ok(allowing.calls.some((call) => call.name === 'pushPointer'));
});

test('previous manifest read failure and schema-invalid previous manifest abort the run', async () => {
  const fetchImpl = apiFetch({
    games: [{ appid: 570, items: 1, updated_at: 5 }],
    catalogs: { 570: [{ appid: 570, market_hash_name: 'A', name: 'A' }] },
  });
  const common = {
    dataset: 'catalog',
    env: baseEnv({ GITHUB_REPOSITORY: 'lounya/tastyrock-mirror', GITHUB_TOKEN: 'tok' }),
    fetchImpl,
    sleep: async () => {},
    now: () => FIXED,
    log: () => {},
    publish: true,
    fs: recordingFs(),
  };

  const readFail = fakeGithub({ readError: new Error('registry unavailable') });
  await assert.rejects(run({ ...common, github: readFail }), /registry unavailable/);
  assert.deepEqual(
    readFail.calls.map((call) => call.name),
    ['readManifest'],
  );

  const broken = previousCatalogManifest([570]);
  broken.games['570'].sha256 = 'nope';
  const schemaFail = fakeGithub({ previous: broken });
  await assert.rejects(run({ ...common, github: schemaFail }), /sha256/);
  assert.deepEqual(
    schemaFail.calls.map((call) => call.name),
    ['readManifest'],
  );
});

test('zero-item games fail unless ALLOW_EMPTY_GAMES=1, including on publish', async () => {
  const fetchImpl = apiFetch({
    games: [{ appid: 730, items: 0, updated_at: 5 }],
    catalogs: { 730: [] },
  });
  const rejectingFs = recordingFs();
  await assert.rejects(
    run({
      dataset: 'catalog',
      env: baseEnv(),
      fetchImpl,
      sleep: async () => {},
      now: () => FIXED,
      log: () => {},
      fs: rejectingFs,
    }),
    /0 catalog items/,
  );
  assert.deepEqual(rejectingFs.writes, []);

  const dir = await mkdtemp(join(tmpdir(), 'tastyrock-refresh-'));
  try {
    await run({
      dataset: 'catalog',
      env: baseEnv({ ALLOW_EMPTY_GAMES: '1', TASTYROCK_OUT_DIR: dir }),
      fetchImpl,
      sleep: async () => {},
      now: () => FIXED,
      log: () => {},
    });
    const manifest = JSON.parse(await readFile(join(dir, 'catalog', 'manifest.json'), 'utf8'));
    assert.equal(manifest.games['730'].count, 0);
    assert.throws(() => validateCatalogManifest(manifest), /count/);
    validateCatalogManifest(manifest, { allowEmptyGames: true });
    const bytes = await readFile(join(dir, 'catalog', manifest.games['730'].file));
    assert.equal(gunzipSync(bytes).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const github = fakeGithub();
  await run({
    dataset: 'catalog',
    env: baseEnv({
      ALLOW_EMPTY_GAMES: '1',
      GITHUB_REPOSITORY: 'lounya/tastyrock-mirror',
      GITHUB_TOKEN: 'tok',
    }),
    fetchImpl,
    sleep: async () => {},
    now: () => FIXED,
    log: () => {},
    publish: true,
    github,
    fs: recordingFs(),
  });
  assert.ok(github.calls.some((call) => call.name === 'uploadAsset'));
});

test('previous empty game is accepted structurally but current empty game still needs the flag', async () => {
  const clock = advancingClock();
  const previous = previousCatalogManifest([570, 730], { emptyAppids: [730] });
  const fetchImpl = apiFetch({
    games: [
      { appid: 570, items: 1, updated_at: 5 },
      { appid: 730, items: 0, updated_at: 5 },
    ],
    catalogs: {
      570: [{ appid: 570, market_hash_name: 'A', name: 'A' }],
      730: [],
    },
  });
  const env = baseEnv({
    GITHUB_REPOSITORY: 'lounya/tastyrock-mirror',
    GITHUB_TOKEN: 'tok',
  });
  const github = fakeGithub({ previous });
  await assert.rejects(
    run({
      dataset: 'catalog',
      env,
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
      log: () => {},
      publish: true,
      github,
      fs: recordingFs(),
    }),
    /0 catalog items/,
  );
  assert.deepEqual(
    github.calls.map((call) => call.name),
    ['readManifest'],
  );

  const allowing = fakeGithub({ previous });
  await run({
    dataset: 'catalog',
    env: { ...env, ALLOW_EMPTY_GAMES: '1' },
    fetchImpl,
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
    publish: true,
    github: allowing,
    fs: recordingFs(),
  });
  assert.ok(allowing.calls.some((call) => call.name === 'uploadAsset'));
});

test('publish mode requires GITHUB_REPOSITORY and GITHUB_TOKEN and rejects game filters', async () => {
  const fetchImpl = apiFetch({ games: [] });
  const github = fakeGithub();
  const base = {
    dataset: 'catalog',
    fetchImpl,
    sleep: async () => {},
    now: () => FIXED,
    log: () => {},
    publish: true,
    github,
    fs: recordingFs(),
  };
  await assert.rejects(run({ ...base, env: baseEnv() }), /GITHUB_REPOSITORY/);
  await assert.rejects(
    run({ ...base, env: baseEnv({ GITHUB_REPOSITORY: 'lounya/tastyrock-mirror' }) }),
    /GITHUB_TOKEN/,
  );
  await assert.rejects(
    run({
      ...base,
      env: baseEnv({
        GITHUB_REPOSITORY: 'lounya/tastyrock-mirror',
        GITHUB_TOKEN: 'tok',
        TASTYROCK_GAMES: '570',
      }),
    }),
    /TASTYROCK_GAMES/,
  );
  assert.deepEqual(github.calls, []);
});

test('TASTYROCK_GAMES limits the local run and rejects unknown appids', async () => {
  const fetchImpl = apiFetch({
    games: [{ appid: 570, items: 1, updated_at: 5 }],
    catalogs: { 570: [{ appid: 570, market_hash_name: 'A', name: 'A' }] },
  });
  const fs = recordingFs();
  const result = await run({
    dataset: 'catalog',
    env: baseEnv({ TASTYROCK_GAMES: '570' }),
    fetchImpl,
    sleep: async () => {},
    now: () => FIXED,
    log: () => {},
    fs,
  });
  assert.deepEqual(Object.keys(result.manifest.games), ['570']);

  await assert.rejects(
    run({
      dataset: 'catalog',
      env: baseEnv({ TASTYROCK_GAMES: '999' }),
      fetchImpl,
      sleep: async () => {},
      now: () => FIXED,
      log: () => {},
      fs,
    }),
    /999/,
  );
});

test('resolveLimiterConfig caps combined catalog and prices traffic under upstream limits', () => {
  assert.deepEqual(
    resolveLimiterConfig('catalog', {
      ratePerMin: 50,
      pricesPerMin: 9,
      pricesSpacingMs: 7000,
    }),
    {
      generalPerMin: 50,
      price: { limit: 1, windowMs: 60_000, minIntervalMs: 0 },
    },
  );
  assert.deepEqual(
    resolveLimiterConfig('prices', {
      ratePerMin: 50,
      pricesPerMin: 9,
      pricesSpacingMs: 7000,
    }),
    {
      generalPerMin: 10,
      price: { limit: 9, windowMs: 60_000, minIntervalMs: 7000 },
    },
  );
  assert.equal(
    resolveLimiterConfig('prices', {
      ratePerMin: 4,
      pricesPerMin: 9,
      pricesSpacingMs: 7000,
    }).generalPerMin,
    4,
  );
});

test('catalog run spaces whole-game price requests at least 60 seconds apart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tastyrock-refresh-'));
  try {
    const clock = advancingClock();
    const priceStarts = [];
    const baseFetch = apiFetch({
      games: [
        { appid: 570, items: 1, updated_at: 5 },
        { appid: 730, items: 1, updated_at: 6 },
      ],
      catalogs: {
        570: [{ appid: 570, market_hash_name: 'A', name: 'A' }],
        730: [{ appid: 730, market_hash_name: 'B', name: 'B' }],
      },
    });
    const fetchImpl = async (url, options) => {
      if (new URL(url).pathname.startsWith('/api/public/prices/')) {
        priceStarts.push(clock.now());
      }
      return baseFetch(url, options);
    };
    await run({
      dataset: 'catalog',
      env: baseEnv({ TASTYROCK_OUT_DIR: dir }),
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
      log: () => {},
    });
    assert.equal(priceStarts.length, 2);
    assert.ok(
      priceStarts[1] - priceStarts[0] >= 60_000,
      `catalog price request gap was ${priceStarts[1] - priceStarts[0]}ms`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('prices run keeps whole-game price downloads at least 7 seconds apart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tastyrock-refresh-'));
  try {
    const clock = advancingClock();
    const priceStarts = [];
    const baseFetch = apiFetch({
      games: [
        { appid: 570, items: 1, updated_at: 5 },
        { appid: 730, items: 1, updated_at: 6 },
      ],
      prices: {
        570: pricePayload(570, ['A']),
        730: pricePayload(730, ['B']),
      },
    });
    const fetchImpl = async (url, options) => {
      if (new URL(url).pathname.startsWith('/api/public/prices/')) {
        priceStarts.push(clock.now());
      }
      return baseFetch(url, options);
    };
    await run({
      dataset: 'prices',
      env: baseEnv({ TASTYROCK_OUT_DIR: dir }),
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
      log: () => {},
    });
    assert.equal(priceStarts.length, 2);
    assert.ok(
      priceStarts[1] - priceStarts[0] >= 7000,
      `prices request gap was ${priceStarts[1] - priceStarts[0]}ms`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unknown dataset is rejected', async () => {
  await assert.rejects(
    run({
      dataset: 'bogus',
      env: baseEnv(),
      fetchImpl: async () => {
        throw new Error('fetch must not be called');
      },
      sleep: async () => {},
      now: () => FIXED,
      log: () => {},
      fs: recordingFs(),
    }),
    /Unknown dataset/,
  );
});
