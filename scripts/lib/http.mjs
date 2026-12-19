function retryAfterMs(headers, now) {
  const raw = headers.get('retry-after');
  if (!raw) return 60_000;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, date - now());
  return 60_000;
}

function backoffMs(attempt) {
  return Math.min(30_000, 1000 * 2 ** (attempt - 1));
}

export function createHttpClient({
  fetchImpl = fetch,
  sleep,
  now = Date.now,
  generalLimiter,
  priceLimiter,
  timeouts = { general: 30_000, price: 120_000 },
  attempts = { general: 10, price: 5 },
  userAgent = 'tastyrock-mirror/1.0',
}) {
  if (typeof sleep !== 'function') throw new Error('createHttpClient requires sleep');
  if (!generalLimiter || !priceLimiter) {
    throw new Error('createHttpClient requires generalLimiter and priceLimiter');
  }

  async function getJson(url, { kind = 'general' } = {}) {
    if (kind !== 'general' && kind !== 'price') {
      throw new Error(`Unknown request kind: ${kind}`);
    }
    const isPrice = kind === 'price';
    const maxAttempts = isPrice ? attempts.price : attempts.general;
    const timeout = isPrice ? timeouts.price : timeouts.general;

    for (let attempt = 1; ; attempt += 1) {
      await generalLimiter.acquire();
      if (isPrice) await priceLimiter.acquire();

      let response;
      try {
        response = await fetchImpl(url, {
          headers: { accept: 'application/json', 'user-agent': userAgent },
          signal: AbortSignal.timeout(timeout),
        });
      } catch (error) {
        if (attempt >= maxAttempts) {
          throw new Error(
            `Request failed for ${url} after ${attempt} attempts: ${error.message}`,
            { cause: error },
          );
        }
        await sleep(backoffMs(attempt));
        continue;
      }

      if (response.status === 429) {
        if (attempt >= maxAttempts) {
          throw new Error(`HTTP 429 for ${url} after ${attempt} attempts`);
        }
        await sleep(retryAfterMs(response.headers, now) + 250);
        continue;
      }

      if (response.status >= 500) {
        if (attempt >= maxAttempts) {
          throw new Error(`HTTP ${response.status} for ${url} after ${attempt} attempts`);
        }
        await sleep(backoffMs(attempt));
        continue;
      }

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status} for ${url}: ${body.slice(0, 200)}`);
      }

      try {
        return await response.json();
      } catch (error) {
        if (attempt >= maxAttempts) {
          throw new Error(`Invalid JSON for ${url} after ${attempt} attempts`, {
            cause: error,
          });
        }
        await sleep(backoffMs(attempt));
      }
    }
  }

  return { getJson };
}
