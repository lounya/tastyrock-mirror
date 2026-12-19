import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import {
  ATTRIBUTION,
  DISCLAIMER,
  RELEASE_TAGS,
  POINTER_BRANCHES,
  jsonlBuffer,
  gzipBytes,
  sha256Hex,
  formatTimestamp,
  buildAsset,
  buildCatalogManifest,
  buildPricesManifest,
} from '../scripts/lib/output.mjs';

const SNAPSHOT_ID = '20261219T183500Z-123456789';
const FETCHED_AT = '2026-12-19T18:35:00.000Z';

test('constants match the spec', () => {
  assert.deepEqual(ATTRIBUTION, {
    text: 'Data by TastyRock',
    url: 'https://tastyrock.com/projects/marketplace/api',
  });
  assert.equal(DISCLAIMER, 'Unofficial mirror, not affiliated with TastyRock or Valve.');
  assert.deepEqual(RELEASE_TAGS, { catalog: 'catalog', prices: 'prices' });
  assert.deepEqual(POINTER_BRANCHES, { catalog: 'catalog-live', prices: 'prices-live' });
});

test('jsonlBuffer writes one JSON object per line with a trailing newline and no blanks', () => {
  const items = [
    { market_hash_name: 'A', n: 1 },
    { market_hash_name: 'B', n: 2 },
  ];
  const text = jsonlBuffer(items).toString('utf8');
  assert.equal(text, '{"market_hash_name":"A","n":1}\n{"market_hash_name":"B","n":2}\n');
  assert.equal(text.includes('\n\n'), false);
});

test('jsonlBuffer of an empty list is an empty buffer', () => {
  const buffer = jsonlBuffer([]);
  assert.equal(buffer.length, 0);
  assert.equal(buffer.toString('utf8'), '');
});

test('gzipBytes and sha256Hex match node primitives', () => {
  const input = Buffer.from('{"a":1}\n');
  const gz = gzipBytes(input);
  assert.equal(gunzipSync(gz).toString('utf8'), '{"a":1}\n');
  assert.equal(sha256Hex(gz), createHash('sha256').update(gz).digest('hex'));
});

test('formatTimestamp renders UTC basic ISO without separators', () => {
  assert.equal(formatTimestamp(0), '19700101T000000Z');
  assert.equal(formatTimestamp(Date.UTC(2026, 11, 19, 18, 35, 0)), '20261219T183500Z');
});

test('buildAsset returns file name, checksums, sizes, and count from compressed bytes', () => {
  const items = [
    { market_hash_name: 'A', price_cents: 1 },
    { market_hash_name: 'B', price_cents: 2 },
  ];
  const asset = buildAsset({ dataset: 'catalog', snapshotId: SNAPSHOT_ID, appid: 570, items });
  assert.equal(asset.fileName, `catalog-${SNAPSHOT_ID}-570.jsonl.gz`);
  assert.equal(asset.count, 2);
  assert.equal(asset.compressedBytes, asset.bytes.length);
  assert.equal(asset.uncompressedBytes, Buffer.byteLength('{"market_hash_name":"A","price_cents":1}\n{"market_hash_name":"B","price_cents":2}\n'));
  assert.equal(asset.sha256, createHash('sha256').update(asset.bytes).digest('hex'));
  const lines = gunzipSync(asset.bytes).toString('utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines, items);
});

test('buildAsset handles an empty item list with a valid empty gzip stream', () => {
  const asset = buildAsset({ dataset: 'prices', snapshotId: SNAPSHOT_ID, appid: 730, items: [] });
  assert.equal(asset.fileName, `prices-${SNAPSHOT_ID}-730.jsonl.gz`);
  assert.equal(asset.count, 0);
  assert.equal(asset.uncompressedBytes, 0);
  assert.ok(asset.compressedBytes > 0);
  assert.equal(gunzipSync(asset.bytes).length, 0);
  assert.match(asset.sha256, /^[0-9a-f]{64}$/);
});

test('buildAsset rejects invalid inputs', () => {
  assert.throws(() => buildAsset({ dataset: 'other', snapshotId: SNAPSHOT_ID, appid: 570, items: [] }), /dataset/);
  assert.throws(() => buildAsset({ dataset: 'catalog', snapshotId: 'bad', appid: 570, items: [] }), /snapshot/i);
  assert.throws(() => buildAsset({ dataset: 'catalog', snapshotId: SNAPSHOT_ID, appid: 0, items: [] }), /appid/i);
  assert.throws(() => buildAsset({ dataset: 'catalog', snapshotId: SNAPSHOT_ID, appid: 570, items: 'no' }), /items/i);
});

test('buildCatalogManifest produces the exact spec shape and nullable source fields', () => {
  const asset = buildAsset({
    dataset: 'catalog',
    snapshotId: SNAPSHOT_ID,
    appid: 570,
    items: [{ market_hash_name: 'A', appid: 570 }],
  });
  const manifest = buildCatalogManifest({
    snapshotId: SNAPSHOT_ID,
    fetchedAt: FETCHED_AT,
    owner: 'lounya',
    repo: 'tastyrock-mirror',
    games: [
      { appid: 570, count: 1, sourceItems: 42, sourceUpdatedAt: 1797689064 },
      { appid: 730, count: 0, sourceItems: null, sourceUpdatedAt: undefined },
    ],
    assets: {
      '570': asset,
      '730': buildAsset({ dataset: 'catalog', snapshotId: SNAPSHOT_ID, appid: 730, items: [] }),
    },
  });

  assert.deepEqual(manifest, {
    schema_version: 1,
    dataset: 'catalog',
    source: 'TastyRock',
    source_url: 'https://tastyrock.com/projects/marketplace/api',
    attribution: {
      text: 'Data by TastyRock',
      url: 'https://tastyrock.com/projects/marketplace/api',
    },
    disclaimer: 'Unofficial mirror, not affiliated with TastyRock or Valve.',
    snapshot_id: SNAPSHOT_ID,
    fetched_at: FETCHED_AT,
    games: {
      '570': {
        appid: 570,
        count: 1,
        source_items: 42,
        source_updated_at: 1797689064,
        file: `catalog-${SNAPSHOT_ID}-570.jsonl.gz`,
        download_url: `https://github.com/lounya/tastyrock-mirror/releases/download/catalog/catalog-${SNAPSHOT_ID}-570.jsonl.gz`,
        sha256: asset.sha256,
        compressed_bytes: asset.compressedBytes,
        uncompressed_bytes: asset.uncompressedBytes,
      },
      '730': {
        appid: 730,
        count: 0,
        source_items: null,
        source_updated_at: null,
        file: `catalog-${SNAPSHOT_ID}-730.jsonl.gz`,
        download_url: `https://github.com/lounya/tastyrock-mirror/releases/download/catalog/catalog-${SNAPSHOT_ID}-730.jsonl.gz`,
        sha256: manifest.games['730'].sha256,
        compressed_bytes: manifest.games['730'].compressed_bytes,
        uncompressed_bytes: 0,
      },
    },
  });
});

test('buildPricesManifest emits source_fields verbatim and per-game fetched_at', () => {
  const asset = buildAsset({
    dataset: 'prices',
    snapshotId: SNAPSHOT_ID,
    appid: 252490,
    items: [{ market_hash_name: 'A', price_cents: 10 }],
  });
  const sourceFields = {
    appid: 252490,
    currency: 'USD',
    generated_at: 1797701658,
    count: 1,
    extra: { nested: [1, 2] },
  };
  const manifest = buildPricesManifest({
    snapshotId: SNAPSHOT_ID,
    fetchedAt: FETCHED_AT,
    owner: 'lounya',
    repo: 'tastyrock-mirror',
    games: [
      {
        appid: 252490,
        count: 1,
        fetchedAt: '2026-12-19T18:35:12.000Z',
        sourceFields,
      },
    ],
    assets: { '252490': asset },
  });

  const entry = manifest.games['252490'];
  assert.equal(entry.appid, 252490);
  assert.equal(entry.count, 1);
  assert.equal(entry.fetch_at, undefined);
  assert.equal(entry.fetched_at, '2026-12-19T18:35:12.000Z');
  assert.deepEqual(entry.source_fields, sourceFields);
  assert.equal(entry.file, `prices-${SNAPSHOT_ID}-252490.jsonl.gz`);
  assert.equal(
    entry.download_url,
    `https://github.com/lounya/tastyrock-mirror/releases/download/prices/prices-${SNAPSHOT_ID}-252490.jsonl.gz`,
  );
  assert.equal(entry.sha256, asset.sha256);
  assert.equal(entry.compressed_bytes, asset.compressedBytes);
  assert.equal(entry.uncompressed_bytes, asset.uncompressedBytes);
  assert.equal(manifest.dataset, 'prices');
  assert.equal(manifest.snapshot_id, SNAPSHOT_ID);
  assert.equal(manifest.fetched_at, FETCHED_AT);
  assert.equal(manifest.schema_version, 1);
  assert.deepEqual(manifest.attribution, ATTRIBUTION);
  assert.equal(manifest.disclaimer, DISCLAIMER);
});

test('manifest builders throw when an asset is missing', () => {
  const base = {
    snapshotId: SNAPSHOT_ID,
    fetchedAt: FETCHED_AT,
    owner: 'lounya',
    repo: 'tastyrock-mirror',
    games: [{ appid: 570, count: 0, sourceItems: null, sourceUpdatedAt: null }],
    assets: {},
  };
  assert.throws(() => buildCatalogManifest(base), /asset/i);
});
