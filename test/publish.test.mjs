import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DISCLAIMER,
  buildAsset,
  buildCatalogManifest,
  buildPricesManifest,
} from '../scripts/lib/output.mjs';
import { publishSnapshot } from '../scripts/lib/publish.mjs';

const SID = '20261219T183500Z-1';
const PREV = '20261219T182500Z-1';
const OLD = '20260101T000000Z-1';
const FETCHED_AT = '2026-12-19T18:35:00.000Z';

function catalogFixture(snapshotId, { empty = false } = {}) {
  const items = empty ? [] : [{ market_hash_name: 'A', appid: 570 }];
  const asset = buildAsset({ dataset: 'catalog', snapshotId, appid: 570, items });
  const manifest = buildCatalogManifest({
    snapshotId,
    fetchedAt: FETCHED_AT,
    owner: 'lounya',
    repo: 'tastyrock-mirror',
    games: [{ appid: 570, count: items.length, sourceItems: items.length, sourceUpdatedAt: 1 }],
    assets: { '570': asset },
  });
  return { manifest, asset };
}

function pricesFixture(snapshotId) {
  const items = [{ market_hash_name: 'A', price_cents: 10 }];
  const asset = buildAsset({ dataset: 'prices', snapshotId, appid: 252490, items });
  const manifest = buildPricesManifest({
    snapshotId,
    fetchedAt: FETCHED_AT,
    owner: 'lounya',
    repo: 'tastyrock-mirror',
    games: [
      {
        appid: 252490,
        count: 1,
        fetchedAt: FETCHED_AT,
        sourceFields: { appid: 252490, currency: 'USD', generated_at: 1, count: 1 },
      },
    ],
    assets: { '252490': asset },
  });
  return { manifest, asset };
}

function fakeGitHub({ assets = [], fail = {} } = {}) {
  const calls = [];
  const github = {
    calls,
    async ensureRelease(tag, body) {
      calls.push({ name: 'ensureRelease', tag, body });
      if (fail.ensureRelease) throw new Error('ensure failed');
      return 1;
    },
    async uploadAsset(releaseId, fileName, bytes) {
      calls.push({ name: 'uploadAsset', releaseId, fileName, bytes });
      if (fail.uploadAsset) throw new Error('upload failed');
      return { id: 1, name: fileName, size: bytes.length };
    },
    async pushPointer(branch, content, message) {
      calls.push({ name: 'pushPointer', branch, content, message });
      if (fail.pushPointer) throw new Error('pointer failed');
      return 'sha';
    },
    async listAssets(tag) {
      calls.push({ name: 'listAssets', tag });
      if (fail.listAssets) throw new Error('list failed');
      return assets;
    },
    async deleteAsset(id) {
      calls.push({ name: 'deleteAsset', id });
      if (fail.deleteAsset && fail.deleteAsset(id)) throw new Error(`delete failed for ${id}`);
    },
  };
  return github;
}

test('publish uploads assets, pushes the pointer, then cleans up old snapshots', async () => {
  const { manifest, asset } = catalogFixture(SID);
  const github = fakeGitHub({
    assets: [
      { id: 100, name: `catalog-${SID}-570.jsonl.gz`, size: 1 },
      { id: 101, name: `catalog-${PREV}-570.jsonl.gz`, size: 1 },
      { id: 102, name: `catalog-${OLD}-570.jsonl.gz`, size: 1 },
      { id: 103, name: 'README.txt', size: 1 },
      { id: 104, name: `prices-${OLD}-570.jsonl.gz`, size: 1 },
    ],
  });

  const result = await publishSnapshot({
    dataset: 'catalog',
    manifest,
    assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
    github,
    previousManifest: catalogFixture(PREV).manifest,
    allowEmptyGames: false,
  });

  assert.deepEqual(result, { uploaded: 1, deleted: 1 });
  assert.deepEqual(
    github.calls.map((call) => call.name),
    ['ensureRelease', 'uploadAsset', 'pushPointer', 'listAssets', 'deleteAsset'],
  );
  assert.equal(github.calls[0].tag, 'catalog');
  assert.match(github.calls[0].body, /Data by TastyRock/);
  assert.match(github.calls[0].body, /https:\/\/tastyrock\.com\/projects\/marketplace\/api/);
  assert.ok(github.calls[0].body.includes(DISCLAIMER));
  assert.equal(github.calls[1].fileName, asset.fileName);
  assert.equal(github.calls[2].branch, 'catalog-live');
  assert.equal(github.calls[2].message, 'Update catalog snapshot manifest');
  assert.equal(github.calls[2].content, `${JSON.stringify(manifest, null, 2)}\n`);
  assert.equal(github.calls[4].id, 102);
});

test('publish for prices uses the prices tag, branch, and message', async () => {
  const { manifest, asset } = pricesFixture(SID);
  const github = fakeGitHub({ assets: [] });
  await publishSnapshot({
    dataset: 'prices',
    manifest,
    assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
    github,
  });
  assert.equal(github.calls[0].tag, 'prices');
  assert.equal(github.calls[2].branch, 'prices-live');
  assert.equal(github.calls[2].message, 'Update prices snapshot manifest');
  assert.equal(github.calls[3].tag, 'prices');
});

test('upload failure aborts before the pointer push and cleanup', async () => {
  const { manifest, asset } = catalogFixture(SID);
  const github = fakeGitHub({ fail: { uploadAsset: true } });
  await assert.rejects(
    publishSnapshot({
      dataset: 'catalog',
      manifest,
      assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
      github,
    }),
    /upload failed/,
  );
  assert.deepEqual(
    github.calls.map((call) => call.name),
    ['ensureRelease', 'uploadAsset'],
  );
});

test('pointer failure propagates and skips cleanup', async () => {
  const { manifest, asset } = catalogFixture(SID);
  const github = fakeGitHub({ fail: { pushPointer: true } });
  await assert.rejects(
    publishSnapshot({
      dataset: 'catalog',
      manifest,
      assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
      github,
    }),
    /pointer failed/,
  );
  assert.deepEqual(
    github.calls.map((call) => call.name),
    ['ensureRelease', 'uploadAsset', 'pushPointer'],
  );
});

test('cleanup failures are logged and non-fatal', async () => {
  const { manifest, asset } = catalogFixture(SID);
  const logs = [];
  const listFails = fakeGitHub({
    assets: [],
    fail: { listAssets: true },
  });
  const result = await publishSnapshot({
    dataset: 'catalog',
    manifest,
    assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
    github: listFails,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(result, { uploaded: 1, deleted: 0 });
  assert.ok(logs.some((line) => /cleanup failed/i.test(line)));

  const deleteLogs = [];
  const deleteFails = fakeGitHub({
    assets: [
      { id: 1, name: `catalog-${OLD}-570.jsonl.gz`, size: 1 },
      { id: 2, name: `catalog-${OLD}-730.jsonl.gz`, size: 1 },
    ],
    fail: { deleteAsset: (id) => id === 1 },
  });
  const deleteResult = await publishSnapshot({
    dataset: 'catalog',
    manifest,
    assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
    github: deleteFails,
    log: (line) => deleteLogs.push(line),
  });
  assert.deepEqual(deleteResult, { uploaded: 1, deleted: 1 });
  assert.ok(deleteLogs.some((line) => /delete failed for 1/.test(line)));
  assert.ok(deleteFails.calls.some((call) => call.name === 'deleteAsset' && call.id === 2));
});

test('missing previous manifest keeps only the new snapshot assets', async () => {
  const { manifest, asset } = catalogFixture(SID);
  const github = fakeGitHub({
    assets: [
      { id: 1, name: `catalog-${SID}-570.jsonl.gz`, size: 1 },
      { id: 2, name: `catalog-${PREV}-570.jsonl.gz`, size: 1 },
    ],
  });
  const result = await publishSnapshot({
    dataset: 'catalog',
    manifest,
    assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
    github,
    previousManifest: null,
  });
  assert.deepEqual(result, { uploaded: 1, deleted: 1 });
  assert.equal(
    github.calls.filter((call) => call.name === 'deleteAsset')[0].id,
    2,
  );
});

test('invalid current manifest fails before any GitHub call', async () => {
  const { manifest, asset } = catalogFixture(SID);
  const broken = structuredClone(manifest);
  broken.schema_version = 2;
  const github = fakeGitHub();
  await assert.rejects(
    publishSnapshot({
      dataset: 'catalog',
      manifest: broken,
      assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
      github,
    }),
    /schema_version/,
  );
  assert.deepEqual(github.calls, []);
});

test('schema-invalid previous manifest fails before any GitHub call', async () => {
  const { manifest, asset } = catalogFixture(SID);
  const brokenPrevious = catalogFixture(PREV).manifest;
  brokenPrevious.games['570'].sha256 = 'nope';
  const github = fakeGitHub();
  await assert.rejects(
    publishSnapshot({
      dataset: 'catalog',
      manifest,
      assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
      github,
      previousManifest: brokenPrevious,
    }),
    /sha256/,
  );
  assert.deepEqual(github.calls, []);
});

test('previous zero-count manifest is accepted even when allowEmptyGames is false now', async () => {
  const { manifest, asset } = catalogFixture(SID);
  const previous = catalogFixture(PREV, { empty: true }).manifest;
  const github = fakeGitHub({
    assets: [
      { id: 1, name: `catalog-${PREV}-570.jsonl.gz`, size: 1 },
      { id: 2, name: `catalog-${OLD}-570.jsonl.gz`, size: 1 },
    ],
  });
  const result = await publishSnapshot({
    dataset: 'catalog',
    manifest,
    assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
    github,
    previousManifest: previous,
    allowEmptyGames: false,
  });
  assert.deepEqual(result, { uploaded: 1, deleted: 1 });
  assert.deepEqual(
    github.calls.filter((call) => call.name === 'deleteAsset').map((call) => call.id),
    [2],
  );
});

test('zero-count current manifest is accepted only with allowEmptyGames', async () => {
  const { manifest, asset } = catalogFixture(SID, { empty: true });
  const rejecting = fakeGitHub();
  await assert.rejects(
    publishSnapshot({
      dataset: 'catalog',
      manifest,
      assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
      github: rejecting,
      allowEmptyGames: false,
    }),
    /count/,
  );
  assert.deepEqual(rejecting.calls, []);

  const accepting = fakeGitHub();
  const result = await publishSnapshot({
    dataset: 'catalog',
    manifest,
    assets: [{ fileName: asset.fileName, bytes: asset.bytes }],
    github: accepting,
    allowEmptyGames: true,
  });
  assert.deepEqual(result, { uploaded: 1, deleted: 0 });
});
