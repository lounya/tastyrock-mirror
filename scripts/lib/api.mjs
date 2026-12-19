export const PAGE_LIMIT = 100;
export const PAGE_OVERLAP = 10;
export const MAX_CATALOG_OFFSET = 50_000;
export const MAX_CATALOG_RESULTS = 50_000;
const PLAN_MAX_MATCHES = 20_000;
const PLAN_MAX_DEPTH = 7;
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

export class CatalogWindowExceededError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CatalogWindowExceededError';
    this.code = 'CATALOG_WINDOW_EXCEEDED';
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

function assertCatalogWindow(total, label) {
  if (total > MAX_CATALOG_RESULTS) {
    throw new CatalogWindowExceededError(
      `${label}: total ${total} exceeds catalog pagination window ${MAX_CATALOG_RESULTS} (max offset ${MAX_CATALOG_OFFSET})`,
    );
  }
}

export function planCatalogQueries(names) {
  if (!Array.isArray(names)) {
    throw new Error('Catalog names must be an array');
  }
  const lower = [];
  for (const name of names) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error('Catalog name must be a non-empty string');
    }
    lower.push(name.toLowerCase());
  }
  if (lower.length === 0) return [];

  const prefixes = new Set();
  for (const name of lower) {
    const max = Math.min(PLAN_MAX_DEPTH, name.length);
    for (let k = 1; k <= max; k += 1) prefixes.add(name.slice(0, k));
  }

  const counts = new Map();
  for (const name of lower) {
    const seen = new Set();
    for (let i = 0; i < name.length; i += 1) {
      const max = Math.min(PLAN_MAX_DEPTH, name.length - i);
      for (let k = 1; k <= max; k += 1) {
        const sub = name.slice(i, i + k);
        if (!prefixes.has(sub) || seen.has(sub)) continue;
        seen.add(sub);
        counts.set(sub, (counts.get(sub) ?? 0) + 1);
      }
    }
  }

  const sorted = [...lower].sort();
  const lowerBound = (value) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const upperBound = (value) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const memo = new Map();
  const solve = (prefix) => {
    const cached = memo.get(prefix);
    if (cached !== undefined) return cached;

    const start = lowerBound(prefix);
    const end = upperBound(`${prefix}\uffff`);
    const subtree = end - start;
    if (subtree === 0) {
      const empty = { cost: 0, queries: [] };
      memo.set(prefix, empty);
      return empty;
    }

    const matches = counts.get(prefix) ?? subtree;
    let bestCost = Number.POSITIVE_INFINITY;
    let bestQueries = null;

    if (prefix.length > 0 && prefix.length <= 100 && matches <= PLAN_MAX_MATCHES) {
      bestCost = Math.ceil(matches / PAGE_LIMIT);
      bestQueries = [prefix];
    }

    if (prefix.length < PLAN_MAX_DEPTH && sorted[start] !== prefix) {
      const chars = new Set();
      for (let i = start; i < end; i += 1) {
        const name = sorted[i];
        if (name.length > prefix.length) chars.add(name[prefix.length]);
      }
      let sum = 0;
      let queries = [];
      for (const char of chars) {
        const child = solve(prefix + char);
        sum += child.cost;
        queries = queries.concat(child.queries);
      }
      if (sum < bestCost) {
        bestCost = sum;
        bestQueries = queries;
      }
    }

    if (bestQueries === null) {
      const fallback = [...new Set(sorted.slice(start, end).map(name => name.slice(0, 100)))];
      bestCost = fallback.length;
      bestQueries = fallback;
    }

    const result = { cost: bestCost, queries: bestQueries };
    memo.set(prefix, result);
    return result;
  };

  return solve('').queries;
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
    assertCatalogWindow(data.total, `Catalog for appid ${appid}`);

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

export async function fetchCatalogByQueries(client, appid, queries, { baseUrl }) {
  if (!Array.isArray(queries)) {
    throw new Error('Catalog queries must be an array');
  }
  const byName = new Map();

  for (const query of queries) {
    if (typeof query !== 'string' || query.length === 0 || query.length > 100) {
      throw new Error(`Catalog query must be 1 to 100 characters, got ${JSON.stringify(query)}`);
    }
    let offset = 0;
    for (;;) {
      const params = new URLSearchParams({
        appid: String(appid),
        q: query,
        sort: 'name',
        limit: String(PAGE_LIMIT),
        offset: String(offset),
      });
      const url = `${baseUrl}/api/public/catalog?${params}`;
      const data = await client.getJson(url);
      validateCatalogPage(data, appid);
      assertCatalogWindow(
        data.total,
        `Catalog query ${JSON.stringify(query)} for appid ${appid}`,
      );

      if (data.items.length === 0) {
        if (offset >= data.total) break;
        throw new Error(
          `Incomplete catalog query ${JSON.stringify(query)} for appid ${appid}: empty page at offset ${offset}, total ${data.total}`,
        );
      }
      if (offset + data.items.length > data.total) {
        throw new Error(
          `Incomplete catalog query ${JSON.stringify(query)} for appid ${appid}: page at offset ${offset} returned ${data.items.length} items, total ${data.total}`,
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
    assertCatalogWindow(data.total, `Catalog search ${JSON.stringify(q)} for appid ${appid}`);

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

  let crawled;
  try {
    crawled = await fetchGameCatalog(client, appid, { baseUrl });
  } catch (error) {
    if (!(error instanceof CatalogWindowExceededError)) throw error;
    const planningSnapshot = await fetchGamePrices(client, appid, { baseUrl, now });
    const queries = planCatalogQueries(
      planningSnapshot.items.map((item) => item.market_hash_name),
    );
    crawled = queries.length === 0
      ? []
      : await fetchCatalogByQueries(client, appid, queries, { baseUrl });
  }
  for (const item of crawled) {
    byName.set(item.market_hash_name, item);
  }

  let priceSnapshot = await fetchGamePrices(client, appid, { baseUrl, now });

  for (let refresh = 0; ; refresh += 1) {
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
    priceSnapshot = await fetchGamePrices(client, appid, { baseUrl, now });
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
