import { ATTRIBUTION, DISCLAIMER, RELEASE_TAGS } from './output.mjs';

const SNAPSHOT_ID_RE = /^\d{8}T\d{6}Z-\d+$/;
const CANONICAL_APPID_RE = /^[1-9]\d*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const OWNER_REPO = '[A-Za-z0-9_.-]+';

function fail(message) {
  throw new Error(`Invalid manifest: ${message}`);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isSnapshotId(value) {
  return typeof value === 'string' && SNAPSHOT_ID_RE.test(value);
}

function validateCommon(manifest, dataset, { allowEmptyGames = false } = {}) {
  if (!isPlainObject(manifest)) fail('manifest must be a JSON object');
  if (manifest.schema_version !== 1) {
    fail(`schema_version must be 1, got ${manifest.schema_version}`);
  }
  if (manifest.dataset !== dataset) fail(`dataset must be ${dataset}, got ${manifest.dataset}`);
  if (manifest.source !== 'TastyRock') fail(`source must be TastyRock, got ${manifest.source}`);
  if (manifest.source_url !== ATTRIBUTION.url) {
    fail(`source_url must be ${ATTRIBUTION.url}, got ${manifest.source_url}`);
  }
  if (
    !isPlainObject(manifest.attribution) ||
    manifest.attribution.text !== ATTRIBUTION.text ||
    manifest.attribution.url !== ATTRIBUTION.url
  ) {
    fail('attribution must contain the linked Data by TastyRock attribution');
  }
  if (manifest.disclaimer !== DISCLAIMER) fail('disclaimer missing or altered');
  if (!isSnapshotId(manifest.snapshot_id)) {
    fail(`snapshot_id is invalid: ${manifest.snapshot_id}`);
  }
  if (!isIsoTimestamp(manifest.fetched_at)) {
    fail(`fetched_at is not a valid timestamp: ${manifest.fetched_at}`);
  }
  if (!isPlainObject(manifest.games)) fail('games must be an object keyed by appid');
  const keys = Object.keys(manifest.games);
  if (keys.length === 0) fail('games must not be empty');

  const tag = RELEASE_TAGS[dataset];
  for (const key of keys) {
    if (!CANONICAL_APPID_RE.test(key)) fail(`game key is not a canonical appid: ${key}`);
    const appid = Number(key);
    if (!Number.isSafeInteger(appid) || String(appid) !== key) {
      fail(`game key is not a safe canonical appid: ${key}`);
    }
    const entry = manifest.games[key];
    if (!isPlainObject(entry)) fail(`game entry ${key} must be an object`);
    if (entry.appid !== appid) fail(`game ${key} appid mismatch: ${entry.appid}`);
    if (!Number.isSafeInteger(entry.count) || entry.count < 0) {
      fail(`game ${key} count must be a non-negative safe integer: ${entry.count}`);
    }
    if (entry.count === 0 && !allowEmptyGames) {
      fail(`game ${key} count must be positive unless ALLOW_EMPTY_GAMES=1`);
    }
    const expectedFile = `${dataset}-${manifest.snapshot_id}-${key}.jsonl.gz`;
    if (entry.file !== expectedFile) {
      fail(`game ${key} file must be ${expectedFile}, got ${entry.file}`);
    }
    const urlRe = new RegExp(
      `^https://github\\.com/${OWNER_REPO}/${OWNER_REPO}/releases/download/${tag}/${escapeRegex(expectedFile)}$`,
    );
    if (typeof entry.download_url !== 'string' || !urlRe.test(entry.download_url)) {
      fail(`game ${key} download_url is invalid: ${entry.download_url}`);
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      fail(`game ${key} sha256 must be 64 lowercase hex characters`);
    }
    if (!Number.isSafeInteger(entry.compressed_bytes) || entry.compressed_bytes <= 0) {
      fail(`game ${key} compressed_bytes must be a positive safe integer`);
    }
    if (!Number.isSafeInteger(entry.uncompressed_bytes) || entry.uncompressed_bytes < 0) {
      fail(`game ${key} uncompressed_bytes must be a non-negative safe integer`);
    }
    if (entry.count === 0 && entry.uncompressed_bytes !== 0) {
      fail(`game ${key} with count 0 must have uncompressed_bytes 0`);
    }
    if (entry.count > 0 && entry.uncompressed_bytes === 0) {
      fail(`game ${key} with items must have uncompressed_bytes > 0`);
    }

    if (dataset === 'catalog') {
      if (!('source_items' in entry)) fail(`game ${key} is missing source_items`);
      if (
        entry.source_items !== null &&
        (!Number.isSafeInteger(entry.source_items) || entry.source_items < 0)
      ) {
        fail(`game ${key} source_items must be null or a non-negative safe integer`);
      }
      if (!('source_updated_at' in entry)) fail(`game ${key} is missing source_updated_at`);
      if (
        entry.source_updated_at !== null &&
        (!Number.isSafeInteger(entry.source_updated_at) || entry.source_updated_at < 0)
      ) {
        fail(`game ${key} source_updated_at must be null or a non-negative safe integer`);
      }
    } else {
      if (!isIsoTimestamp(entry.fetched_at)) {
        fail(`game ${key} fetched_at is not a valid timestamp: ${entry.fetched_at}`);
      }
      if (!isPlainObject(entry.source_fields)) {
        fail(`game ${key} is missing source_fields`);
      }
      const sf = entry.source_fields;
      if (sf.appid !== appid) fail(`game ${key} source_fields.appid mismatch: ${sf.appid}`);
      if (sf.currency !== 'USD') {
        fail(`game ${key} source_fields.currency must be USD, got ${sf.currency}`);
      }
      if (!Number.isSafeInteger(sf.count) || sf.count !== entry.count) {
        fail(`game ${key} source_fields.count mismatch: ${sf.count} vs ${entry.count}`);
      }
    }
  }
}

export function validateCatalogManifest(manifest, options = {}) {
  validateCommon(manifest, 'catalog', options);
}

export function validatePricesManifest(manifest, options = {}) {
  validateCommon(manifest, 'prices', options);
}
