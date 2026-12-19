import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAsset,
  buildCatalogManifest,
  buildPricesManifest,
} from '../scripts/lib/output.mjs';
import {
  isSnapshotId,
  validateCatalogManifest,
  validatePricesManifest,
} from '../scripts/lib/manifest.mjs';

const SNAPSHOT_ID = '20261219T183500Z-123456789';
const FETCHED_AT = '2026-12-19T18:35:00.000Z';

function catalogManifest(overrides = {}) {
  const items = overrides.items ?? [{ market_hash_name: 'A', appid: 570 }];
  const asset = buildAsset({
    dataset: 'catalog',
    snapshotId: SNAPSHOT_ID,
    appid: 570,
    items,
  });
  return buildCatalogManifest({
    snapshotId: SNAPSHOT_ID,
    fetchedAt: FETCHED_AT,
    owner: 'lounya',
    repo: 'tastyrock-mirror',
    games: [
      {
        appid: 570,
        count: items.length,
        sourceItems: overrides.sourceItems ?? 2,
        sourceUpdatedAt: overrides.sourceUpdatedAt ?? 123,
      },
    ],
    assets: { '570': asset },
  });
}

function pricesManifest(overrides = {}) {
  const items = overrides.items ?? [{ market_hash_name: 'A', price_cents: 10 }];
  const asset = buildAsset({
    dataset: 'prices',
    snapshotId: SNAPSHOT_ID,
    appid: 252490,
    items,
  });
  return buildPricesManifest({
    snapshotId: SNAPSHOT_ID,
    fetchedAt: FETCHED_AT,
    owner: 'lounya',
    repo: 'tastyrock-mirror',
    games: [
      {
        appid: 252490,
        count: items.length,
        fetchedAt: '2026-12-19T18:35:12.000Z',
        sourceFields: overrides.sourceFields ?? {
          appid: 252490,
          currency: 'USD',
          generated_at: 12345,
          count: items.length,
        },
      },
    ],
    assets: { '252490': asset },
  });
}

function mutate(base, fn) {
  const copy = structuredClone(base);
  fn(copy);
  return copy;
}

test('isSnapshotId accepts the documented format only', () => {
  assert.equal(isSnapshotId('20261219T183500Z-123'), true);
  assert.equal(isSnapshotId('20261219T183500Z-0'), true);
  assert.equal(isSnapshotId('2026-12-19'), false);
  assert.equal(isSnapshotId('20261219T183500Z'), false);
  assert.equal(isSnapshotId('20261219T183500Z-x'), false);
  assert.equal(isSnapshotId(null), false);
});

test('valid catalog and prices manifests pass', () => {
  assert.doesNotThrow(() => validateCatalogManifest(catalogManifest()));
  assert.doesNotThrow(() => validateCatalogManifest(catalogManifest({ sourceItems: null, sourceUpdatedAt: null })));
  assert.doesNotThrow(() => validatePricesManifest(pricesManifest()));
  assert.doesNotThrow(() =>
    validatePricesManifest(
      pricesManifest({
        sourceFields: {
          appid: 252490,
          currency: 'USD',
          generated_at: 12345,
          count: 1,
          future_top: { preserved: true },
        },
      }),
    ),
  );
});

test('zero-count games require allowEmptyGames', () => {
  const manifest = catalogManifest({ items: [], sourceItems: 0 });
  assert.equal(manifest.games['570'].count, 0);
  assert.equal(manifest.games['570'].uncompressed_bytes, 0);
  assert.throws(() => validateCatalogManifest(manifest), /count/);
  assert.doesNotThrow(() => validateCatalogManifest(manifest, { allowEmptyGames: true }));

  const prices = pricesManifest({ items: [] });
  assert.throws(() => validatePricesManifest(prices), /count/);
  assert.doesNotThrow(() => validatePricesManifest(prices, { allowEmptyGames: true }));
});

test('catalog manifest rejects malformed fields', () => {
  const base = catalogManifest();
  const cases = [
    ['schema_version', (m) => (m.schema_version = 2), /schema_version/],
    ['dataset', (m) => (m.dataset = 'prices'), /dataset/],
    ['source', (m) => delete m.source, /source/],
    ['source value', (m) => (m.source = 'Other'), /source/],
    ['source_url', (m) => (m.source_url = 'https://example.com'), /source_url/],
    ['attribution', (m) => delete m.attribution, /attribution/],
    ['attribution text', (m) => (m.attribution.text = 'Data'), /attribution/],
    ['disclaimer', (m) => delete m.disclaimer, /disclaimer/],
    ['snapshot_id', (m) => (m.snapshot_id = '2026-12-19'), /snapshot_id/],
    ['fetched_at', (m) => (m.fetched_at = 'not a date'), /fetched_at/],
    ['games empty', (m) => (m.games = {}), /games/],
    ['games array', (m) => (m.games = []), /games/],
    ['non-canonical key', (m) => (m.games['0570'] = m.games['570']), /appid/],
    ['non-numeric key', (m) => (m.games.abc = m.games['570']), /appid/],
    ['appid mismatch', (m) => (m.games['570'].appid = 730), /appid/],
    ['negative count', (m) => (m.games['570'].count = -1), /count/],
    ['bad file', (m) => (m.games['570'].file = 'catalog-wrong-570.jsonl.gz'), /file/],
    ['bad url host', (m) => (m.games['570'].download_url = m.games['570'].download_url.replace('github.com', 'example.com')), /download_url/],
    ['bad url tag', (m) => (m.games['570'].download_url = m.games['570'].download_url.replace('/download/catalog/', '/download/prices/')), /download_url/],
    ['short sha', (m) => (m.games['570'].sha256 = 'abc'), /sha256/],
    ['uppercase sha', (m) => (m.games['570'].sha256 = 'A'.repeat(64)), /sha256/],
    ['zero compressed', (m) => (m.games['570'].compressed_bytes = 0), /compressed_bytes/],
    ['negative uncompressed', (m) => (m.games['570'].uncompressed_bytes = -1), /uncompressed_bytes/],
    ['count without bytes', (m) => (m.games['570'].uncompressed_bytes = 0), /uncompressed_bytes/],
    ['source_items missing', (m) => delete m.games['570'].source_items, /source_items/],
    ['source_items negative', (m) => (m.games['570'].source_items = -1), /source_items/],
    ['source_items string', (m) => (m.games['570'].source_items = '2'), /source_items/],
    ['source_updated_at string', (m) => (m.games['570'].source_updated_at = '123'), /source_updated_at/],
    ['source_updated_at missing', (m) => delete m.games['570'].source_updated_at, /source_updated_at/],
  ];
  for (const [name, fn, pattern] of cases) {
    assert.throws(() => validateCatalogManifest(mutate(base, fn)), pattern, name);
  }
});

test('zero-count catalog manifest still requires consistent sizes', () => {
  const empty = catalogManifest({ items: [] });
  assert.throws(
    () =>
      validateCatalogManifest(
        mutate(empty, (m) => (m.games['570'].uncompressed_bytes = 5)),
        { allowEmptyGames: true },
      ),
    /uncompressed_bytes/,
  );
});

test('prices manifest rejects malformed fields', () => {
  const base = pricesManifest();
  const cases = [
    ['dataset', (m) => (m.dataset = 'catalog'), /dataset/],
    ['per-game fetched_at missing', (m) => delete m.games['252490'].fetched_at, /fetched_at/],
    ['per-game fetched_at invalid', (m) => (m.games['252490'].fetched_at = 'nope'), /fetched_at/],
    ['source_fields missing', (m) => delete m.games['252490'].source_fields, /source_fields/],
    ['currency', (m) => (m.games['252490'].source_fields.currency = 'EUR'), /USD|currency/],
    ['source appid', (m) => (m.games['252490'].source_fields.appid = 570), /appid/],
    ['source count', (m) => (m.games['252490'].source_fields.count = 5), /count/],
    ['source count non-integer', (m) => (m.games['252490'].source_fields.count = '1'), /count/],
    ['file', (m) => (m.games['252490'].file = `prices-${SNAPSHOT_ID}-570.jsonl.gz`), /file/],
    ['negative count', (m) => (m.games['252490'].count = -1), /count/],
  ];
  for (const [name, fn, pattern] of cases) {
    assert.throws(() => validatePricesManifest(mutate(base, fn)), pattern, name);
  }
});
