import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

export const ATTRIBUTION = {
  text: 'Data by TastyRock',
  url: 'https://tastyrock.com/projects/marketplace/api',
};
export const DISCLAIMER = 'Unofficial mirror, not affiliated with TastyRock or Valve.';
export const RELEASE_TAGS = { catalog: 'catalog', prices: 'prices' };
export const POINTER_BRANCHES = { catalog: 'catalog-live', prices: 'prices-live' };

const SNAPSHOT_ID_RE = /^\d{8}T\d{6}Z-\d+$/;

function assertDataset(dataset) {
  if (dataset !== 'catalog' && dataset !== 'prices') {
    throw new Error(`Unknown dataset: ${dataset}`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

export function jsonlBuffer(items) {
  if (!Array.isArray(items)) throw new Error('items must be an array');
  if (items.length === 0) return Buffer.alloc(0);
  return Buffer.from(`${items.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
}

export function gzipBytes(buffer) {
  return gzipSync(buffer, { level: 9 });
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function formatTimestamp(ms) {
  if (!Number.isFinite(ms)) throw new Error(`formatTimestamp expects a finite number, got ${ms}`);
  const date = new Date(ms);
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

export function buildAsset({ dataset, snapshotId, appid, items }) {
  assertDataset(dataset);
  if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(snapshotId)) {
    throw new Error(`Invalid snapshot ID: ${snapshotId}`);
  }
  if (!Number.isSafeInteger(appid) || appid <= 0) {
    throw new Error(`Invalid appid: ${appid}`);
  }
  const uncompressed = jsonlBuffer(items);
  const bytes = gzipBytes(uncompressed);
  return {
    fileName: `${dataset}-${snapshotId}-${appid}.jsonl.gz`,
    bytes,
    sha256: sha256Hex(bytes),
    compressedBytes: bytes.length,
    uncompressedBytes: uncompressed.length,
    count: items.length,
  };
}

function buildManifest(dataset, { snapshotId, fetchedAt, owner, repo, games, assets }) {
  assertDataset(dataset);
  if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(snapshotId)) {
    throw new Error(`Invalid snapshot ID: ${snapshotId}`);
  }
  assertNonEmptyString(fetchedAt, 'fetchedAt');
  assertNonEmptyString(owner, 'owner');
  assertNonEmptyString(repo, 'repo');
  if (!Array.isArray(games)) throw new Error('games must be an array');
  if (typeof assets !== 'object' || assets === null) {
    throw new Error('assets must be an object keyed by appid');
  }

  const tag = RELEASE_TAGS[dataset];
  const manifest = {
    schema_version: 1,
    dataset,
    source: 'TastyRock',
    source_url: ATTRIBUTION.url,
    attribution: { ...ATTRIBUTION },
    disclaimer: DISCLAIMER,
    snapshot_id: snapshotId,
    fetched_at: fetchedAt,
    games: {},
  };

  for (const game of games) {
    const key = String(game.appid);
    const asset = assets[key];
    if (!asset || typeof asset.fileName !== 'string') {
      throw new Error(`Missing asset for appid ${key}`);
    }
    const common = {
      appid: game.appid,
      count: game.count,
    };
    const fields =
      dataset === 'catalog'
        ? {
            source_items: game.sourceItems ?? null,
            source_updated_at: game.sourceUpdatedAt ?? null,
          }
        : {
            fetched_at: game.fetchedAt,
            source_fields: { ...game.sourceFields },
          };
    manifest.games[key] = {
      ...common,
      ...fields,
      file: asset.fileName,
      download_url: `https://github.com/${owner}/${repo}/releases/download/${tag}/${asset.fileName}`,
      sha256: asset.sha256,
      compressed_bytes: asset.compressedBytes,
      uncompressed_bytes: asset.uncompressedBytes,
    };
  }

  return manifest;
}

export function buildCatalogManifest(options) {
  return buildManifest('catalog', options);
}

export function buildPricesManifest(options) {
  return buildManifest('prices', options);
}
