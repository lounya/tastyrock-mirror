import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRollingLimiter,
  createSpacingLimiter,
  createPriceLimiter,
} from '../scripts/lib/rate.mjs';

function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      assert.ok(ms >= 0, `negative sleep ${ms}`);
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
    get t() {
      return t;
    },
  };
}

test('rolling limiter allows the limit at one instant and waits for the window on the next', async () => {
  const clock = fakeClock();
  const limiter = createRollingLimiter({
    limit: 3,
    windowMs: 60_000,
    now: clock.now,
    sleep: clock.sleep,
  });

  await limiter.acquire();
  await limiter.acquire();
  await limiter.acquire();
  assert.equal(clock.t, 0);
  assert.equal(limiter.size(), 3);

  await limiter.acquire();
  assert.equal(clock.t, 60_000);
  assert.equal(limiter.size(), 1);

  await limiter.acquire();
  await limiter.acquire();
  assert.equal(clock.t, 60_000);
  assert.equal(limiter.size(), 3);
});

test('rolling limiter evicts timestamps older than the window', async () => {
  const clock = fakeClock();
  const limiter = createRollingLimiter({
    limit: 2,
    windowMs: 1000,
    now: clock.now,
    sleep: clock.sleep,
  });
  await limiter.acquire();
  clock.advance(500);
  await limiter.acquire();
  clock.advance(300);
  await limiter.acquire();
  assert.equal(clock.t, 1000);
  assert.equal(limiter.size(), 2);
});

test('spacing limiter enforces the minimum interval between starts', async () => {
  const clock = fakeClock();
  const limiter = createSpacingLimiter({
    minIntervalMs: 7000,
    now: clock.now,
    sleep: clock.sleep,
  });
  await limiter.acquire();
  assert.equal(clock.t, 0);
  await limiter.acquire();
  assert.equal(clock.t, 7000);
  clock.advance(1000);
  await limiter.acquire();
  assert.equal(clock.t, 14_000);
});

test('rolling limiter never exceeds 9 stamps in any 60s window', async () => {
  const clock = fakeClock();
  const stamps = [];
  const limiter = createRollingLimiter({
    limit: 9,
    windowMs: 60_000,
    now: clock.now,
    sleep: async (ms) => {
      clock.advance(ms);
    },
  });
  for (let i = 0; i < 30; i += 1) {
    await limiter.acquire();
    stamps.push(clock.t);
  }
  for (let i = 0; i < stamps.length; i += 1) {
    const inWindow = stamps.filter(
      (stamp) => stamp >= stamps[i] && stamp < stamps[i] + 60_000,
    ).length;
    assert.ok(inWindow <= 9, `window at ${stamps[i]} has ${inWindow} stamps`);
  }
});

test('price limiter enforces both rolling cap and spacing', async () => {
  const clock = fakeClock();
  const starts = [];
  const limiter = createPriceLimiter({
    limit: 2,
    windowMs: 60_000,
    minIntervalMs: 7000,
    now: clock.now,
    sleep: clock.sleep,
  });

  for (let i = 0; i < 5; i += 1) {
    await limiter.acquire();
    starts.push(clock.t);
  }

  for (let i = 1; i < starts.length; i += 1) {
    assert.ok(
      starts[i] - starts[i - 1] >= 7000,
      `starts ${starts[i - 1]} -> ${starts[i]} violate spacing`,
    );
  }
  for (let i = 0; i < starts.length; i += 1) {
    const inWindow = starts.filter(
      (start) => start >= starts[i] && start < starts[i] + 60_000,
    ).length;
    assert.ok(inWindow <= 2, `window at ${starts[i]} has ${inWindow} starts`);
  }
  assert.ok(clock.t >= 28_000, `expected at least 28s, got ${clock.t}`);
});

test('price limiter default shape is 9 per minute and 7s spacing', async () => {
  const clock = fakeClock();
  const limiter = createPriceLimiter({
    now: clock.now,
    sleep: clock.sleep,
  });
  const starts = [];
  for (let i = 0; i < 10; i += 1) {
    await limiter.acquire();
    starts.push(clock.t);
  }
  for (let i = 1; i < starts.length; i += 1) {
    assert.ok(starts[i] - starts[i - 1] >= 7000);
  }
  assert.equal(starts[9], 63_000);
});
