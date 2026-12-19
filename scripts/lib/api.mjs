export const PAGE_LIMIT = 100;
export const PAGE_OVERLAP = 10;
const MAX_CATALOG_BACKFILL = 200;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareByName(a, b) {
  const left = a.market_hash_name;
  const right = b.market_hash_name;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function isSafeAppid(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export class CatalogItemNotFoundError extends Error {
  constructor(appid, name) {
    super(`Catalog item ${name} for appid ${appid} was not found`);
    this.name = 'CatalogItemNotFoundError';
    this.code = 'CATALOG_ITEM_NOT_FOUND';
    this.appid = appid;
    this.marketHashName = name;
  }
}

export function sanitizeItem(item) {
  return Object.fromEntries(
    Object.entries(item).filter(([key]) => !/price/i.test(key)),
  );
}

function validateCatalogItem(item, appid) {
  if (!isPlainObject(item)) {
    throw new Error(`Catalog item for appid ${appid} must be an object`);
  }
  if (typeof item.market_hash_name !== 'string' || item.market_hash_name.length === 0) {
    throw new Error(`Catalog item for appid ${appid} has no market_hash_name`);
  }
  if (item.appid !== appid) {
    throw new Error(
      `Catalog item ${item.market_hash_name} has appid ${item.appid}, expected ${appid}`,
    );
  }
}

function validateCatalogPage(data, appid) {
  if (!isPlainObject(data)) {
    throw new Error(`Catalog response for appid ${appid} must be a JSON object`);
  }
  if (!Array.isArray(data.items)) {
    throw new Error(`Catalog response for appid ${appid} has no items array`);
  }
  if (!Number.isSafeInteger(data.total) || data.total < 0) {
    throw new Error(`Catalog response for appid ${appid} has invalid total: ${data.total}`);
  }
}

function advanceOffset(itemsLength, total, offset) {
  if (offset + itemsLength >= total) return null;
  const overlap = itemsLength === PAGE_LIMIT ? PAGE_OVERLAP : 0;
  return offset + itemsLength - overlap;
}

function normalizeOptionalInteger(value, label, { allowNull = true } = {}) {
  if (value === undefined) return null;
  if (value === null && allowNull) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer, got ${value}`);
  }
  return value;
}

export async function fetchGamesList(client, { baseUrl }) {
  const data = await client.getJson(`${baseUrl}/api/public/catalog/games`);
  if (!isPlainObject(data)) throw new Error('Games response must be a JSON object');
  if (!Array.isArray(data.games)) throw new Error('Games response has no games array');
  if (data.games.length === 0) throw new Error('Games response returned an empty games array');

  const seen = new Set();
  const games = [];
  for (const entry of data.games) {
    if (!isPlainObject(entry)) throw new Error('Games entry must be an object');
    if (!isSafeAppid(entry.appid)) {
      throw new Error(`Games entry has invalid appid: ${entry.appid}`);
    }
    if (seen.has(entry.appid)) continue;
    seen.add(entry.appid);
    games.push({
      appid: entry.appid,
      items: normalizeOptionalInteger(entry.items, `items for appid ${entry.appid}`),
      updated_at: normalizeOptionalInteger(entry.updated_at, `updated_at for appid ${entry.appid}`),
    });
  }
  if (games.length === 0) throw new Error('Games response contained no valid appids');
  return games;
}

export async function fetchGameCatalog(client, appid, { baseUrl }) {
  const byName = new Map();
  let offset = 0;

  for (;;) {
    const url = `${baseUrl}/api/public/catalog?appid=${appid}&sort=name&limit=${PAGE_LIMIT}&offset=${offset}`;
    const data = await client.getJson(url);
    validateCatalogPage(data, appid);

    if (data.items.length === 0) {
      if (offset >= data.total) break;
      throw new Error(
        `Incomplete catalog for appid ${appid}: empty page at offset ${offset}, total ${data.total}`,
      );
    }
    if (offset + data.items.length > data.total) {
      throw new Error(
        `Incomplete catalog for appid ${appid}: page at offset ${offset} returned ${data.items.length} items, total ${data.total}`,
      );
    }

    const pageNames = new Set();
    for (const item of data.items) {
      validateCatalogItem(item, appid);
      if (pageNames.has(item.market_hash_name)) {
        throw new Error(
          `Duplicate catalog market_hash_name for appid ${appid} on one page: ${item.market_hash_name}`,
        );
      }
      pageNames.add(item.market_hash_name);
      byName.set(item.market_hash_name, sanitizeItem(item));
    }

    const nextOffset = advanceOffset(data.items.length, data.total, offset);
    if (nextOffset === null) break;
    offset = nextOffset;
  }

  return [...byName.values()].sort(compareByName);
}

export async function fetchCatalogItemByName(client, appid, name, { baseUrl }) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('Catalog search name must be a non-empty string');
  }
  const q = name.slice(0, 100);
  let offset = 0;

  for (;;) {
    const params = new URLSearchParams({
      appid: String(appid),
      q,
      sort: 'name',
      limit: String(PAGE_LIMIT),
      offset: String(offset),
    });
    const data = await client.getJson(`${baseUrl}/api/public/catalog?${params}`);
    validateCatalogPage(data, appid);

    if (data.items.length === 0) {
      if (offset >= data.total) break;
      throw new Error(
        `Incomplete catalog search for appid ${appid}: empty page at offset ${offset}, total ${data.total}`,
      );
    }
    if (offset + data.items.length > data.total) {
      throw new Error(
        `Incomplete catalog search for appid ${appid}: page at offset ${offset} returned ${data.items.length} items, total ${data.total}`,
      );
    }

    for (const item of data.items) {
      validateCatalogItem(item, appid);
      if (item.market_hash_name === name) return sanitizeItem(item);
    }

    const nextOffset = advanceOffset(data.items.length, data.total, offset);
    if (nextOffset === null) break;
    offset = nextOffset;
  }

  throw new CatalogItemNotFoundError(appid, name);
}

export async function fetchCatalogForGame(client, appid, { baseUrl, now = Date.now }) {
  const byName = new Map();
  for (const item of await fetchGameCatalog(client, appid, { baseUrl })) {
    byName.set(item.market_hash_name, item);
  }

  for (let refresh = 0; ; refresh += 1) {
    const priceSnapshot = await fetchGamePrices(client, appid, { baseUrl, now });
    const target = new Set(priceSnapshot.items.map((item) => item.market_hash_name));

    for (const existing of [...byName.keys()]) {
      if (!target.has(existing)) byName.delete(existing);
    }

    const missing = [...target].filter((name) => !byName.has(name));
    if (missing.length === 0) return [...byName.values()].sort(compareByName);
    if (missing.length > MAX_CATALOG_BACKFILL) {
      throw new Error(
        `Incomplete catalog for appid ${appid}: missing ${missing.length} of ${target.size} target names`,
      );
    }

    let targetMoved = false;
    for (const name of missing) {
      try {
        byName.set(name, await fetchCatalogItemByName(client, appid, name, { baseUrl }));
      } catch (error) {
        if (error instanceof CatalogItemNotFoundError) {
          targetMoved = true;
        } else {
          throw error;
        }
      }
    }

    if (!targetMoved) return [...byName.values()].sort(compareByName);
    if (refresh >= 1) {
      const stillMissing = [...target].filter((name) => !byName.has(name));
      throw new Error(
        `Catalog items for appid ${appid} not found after price target refresh: ${stillMissing.slice(0, 5).join(', ')}`,
      );
    }
  }
}

export async function fetchGamePrices(client, appid, { baseUrl, now = Date.now }) {
  const data = await client.getJson(`${baseUrl}/api/public/prices/${appid}`, { kind: 'price' });
  if (!isPlainObject(data)) throw new Error(`Prices response for appid ${appid} must be an object`);
  if (data.appid !== appid) {
    throw new Error(`Prices response has appid ${data.appid}, expected ${appid}`);
  }
  if (!Array.isArray(data.items)) {
    throw new Error(`Prices response for appid ${appid} has no items array`);
  }
  if (data.currency !== 'USD') {
    throw new Error(`Prices response for appid ${appid} must be USD, got ${data.currency}`);
  }
  if (!Number.isSafeInteger(data.count) || data.count < 0) {
    throw new Error(`Prices response for appid ${appid} has invalid count: ${data.count}`);
  }
  if (data.count !== data.items.length) {
    throw new Error(
      `Incomplete prices for appid ${appid}: count ${data.count} does not match ${data.items.length} items`,
    );
  }

  const seen = new Set();
  for (const item of data.items) {
    if (!isPlainObject(item)) {
      throw new Error(`Price item for appid ${appid} must be an object`);
    }
    if (typeof item.market_hash_name !== 'string' || item.market_hash_name.length === 0) {
      throw new Error(`Price item for appid ${appid} has no market_hash_name`);
    }
    if (seen.has(item.market_hash_name)) {
      throw new Error(
        `Duplicate price market_hash_name for appid ${appid}: ${item.market_hash_name}`,
      );
    }
    seen.add(item.market_hash_name);
  }
  if (seen.size !== data.count) {
    throw new Error(
      `Incomplete prices for appid ${appid}: ${seen.size} unique names, expected ${data.count}`,
    );
  }

  const sourceFields = Object.fromEntries(
    Object.entries(data).filter(([key]) => key !== 'notice' && key !== 'items'),
  );
  return {
    appid,
    items: [...data.items].sort(compareByName),
    source_fields: sourceFields,
    fetched_at: new Date(now()).toISOString(),
  };
}
