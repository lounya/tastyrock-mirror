export function createRollingLimiter({ limit, windowMs = 60_000, now = Date.now, sleep }) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`rolling limiter limit must be a positive integer, got ${limit}`);
  }
  const stamps = [];

  async function acquire() {
    for (;;) {
      const t = now();
      while (stamps.length > 0 && stamps[0] <= t - windowMs) stamps.shift();
      if (stamps.length < limit) {
        stamps.push(t);
        return;
      }
      const wait = stamps[0] + windowMs - t;
      await sleep(wait > 0 ? wait : 0);
    }
  }

  return { acquire, size: () => stamps.length };
}

export function createSpacingLimiter({ minIntervalMs, now = Date.now, sleep }) {
  if (!Number.isInteger(minIntervalMs) || minIntervalMs < 0) {
    throw new Error(`spacing limiter interval must be a non-negative integer, got ${minIntervalMs}`);
  }
  let last = null;

  async function acquire() {
    if (last !== null) {
      const wait = last + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
    }
    last = now();
  }

  return { acquire, last: () => last };
}

export function createPriceLimiter({
  limit = 9,
  windowMs = 60_000,
  minIntervalMs = 7000,
  now = Date.now,
  sleep,
} = {}) {
  const rolling = createRollingLimiter({ limit, windowMs, now, sleep });
  const spacing = createSpacingLimiter({ minIntervalMs, now, sleep });
  let count = 0;

  async function acquire() {
    await rolling.acquire();
    await spacing.acquire();
    count += 1;
  }

  return { acquire, size: () => count };
}
