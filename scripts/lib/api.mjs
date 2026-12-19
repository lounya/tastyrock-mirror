export const PAGE_LIMIT = 100;
export const SITEMAP_LIMIT = 10_000;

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

export function sanitizeItem(item) {
  return Object.fromEntries(
    Object.entries(item).filter(([key]) => !/price/i.test(key)),
  );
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
  let total = null;

  while (total === null || offset < total) {
    const url = `${baseUrl}/api/public/catalog?appid=${appid}&sort=name&limit=${PAGE_LIMIT}&offset=${offset}`;
    const data = await client.getJson(url);
    if (!isPlainObject(data)) {
      throw new Error(`Catalog response for appid ${appid} must be a JSON object`);
    }
    if (!Array.isArray(data.items)) {
      throw new Error(`Catalog response for appid ${appid} has no items array`);
    }
    if (!Number.isSafeInteger(data.total) || data.total < 0) {
      throw new Error(`Catalog response for appid ${appid} has invalid total: ${data.total}`);
    }
    if (total !== null && data.total !== total) {
      throw new Error(
        `Catalog total changed for appid ${appid} at offset ${offset}: ${total} -> ${data.total}`,
      );
    }
    total = data.total;

    if (data.items.length === 0) {
      if (offset === total) break;
      throw new Error(
        `Incomplete catalog for appid ${appid}: empty page at offset ${offset}, total ${total}`,
      );
    }

    for (const item of data.items) {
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
      if (byName.has(item.market_hash_name)) {
        throw new Error(
          `Duplicate catalog market_hash_name for appid ${appid}: ${item.market_hash_name}`,
        );
      }
      byName.set(item.market_hash_name, sanitizeItem(item));
    }
    offset += data.items.length;
  }

  if (byName.size !== total) {
    throw new Error(
      `Incomplete catalog for appid ${appid}: got ${byName.size} unique items, expected ${total}`,
    );
  }
  return [...byName.values()].sort(compareByName);
}

export async function fetchSitemapNames(client, appid, { baseUrl }) {
  const names = [];
  const seen = new Set();
  let offset = 0;
  let total = null;

  while (total === null || offset < total) {
    const url = `${baseUrl}/api/public/sitemap/catalog?appid=${appid}&limit=${SITEMAP_LIMIT}&offset=${offset}`;
    const data = await client.getJson(url);
    if (!isPlainObject(data)) {
      throw new Error(`Sitemap response for appid ${appid} must be a JSON object`);
    }
    if (!Array.isArray(data.items)) {
      throw new Error(`Sitemap response for appid ${appid} has no items array`);
    }
    if (!Number.isSafeInteger(data.total) || data.total < 0) {
      throw new Error(`Sitemap response for appid ${appid} has invalid total: ${data.total}`);
    }
    if (total !== null && data.total !== total) {
      throw new Error(
        `Sitemap total changed for appid ${appid} at offset ${offset}: ${total} -> ${data.total}`,
      );
    }
    total = data.total;

    if (data.items.length === 0) {
      if (offset === total) break;
      throw new Error(
        `Incomplete sitemap for appid ${appid}: empty page at offset ${offset}, total ${total}`,
      );
    }

    for (const item of data.items) {
      const name = isPlainObject(item) ? item.market_hash_name : undefined;
      if (typeof name !== 'string' || name.length === 0) {
        throw new Error(`Sitemap item for appid ${appid} has no market_hash_name`);
      }
      if (seen.has(name)) {
        throw new Error(`Duplicate sitemap market_hash_name for appid ${appid}: ${name}`);
      }
      seen.add(name);
      names.push(name);
    }
    offset += data.items.length;
  }

  if (names.length !== total) {
    throw new Error(
      `Incomplete sitemap for appid ${appid}: got ${names.length} names, expected ${total}`,
    );
  }
  return names;
}

export function assertMatchesSitemap(items, sitemapNames) {
  const catalogNames = new Set(
    items.map((item) => (typeof item === 'string' ? item : item.market_hash_name)),
  );
  const sitemap = new Set(sitemapNames);

  const missing = [...sitemap].filter((name) => !catalogNames.has(name));
  if (missing.length > 0) {
    throw new Error(
      `Incomplete catalog: ${missing.length} sitemap names missing from catalog, e.g. ${missing.slice(0, 3).join(', ')}`,
    );
  }

  const extra = [...catalogNames].filter((name) => !sitemap.has(name));
  if (extra.length > 0) {
    throw new Error(
      `Catalog has ${extra.length} names not in sitemap, e.g. ${extra.slice(0, 3).join(', ')}`,
    );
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
