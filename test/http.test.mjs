import test from 'node:test';
import assert from 'node:assert/strict';
import { createHttpClient } from '../scripts/lib/http.mjs';

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function recordingLimiter(label, events) {
  return {
    async acquire() {
      events.push(label);
    },
  };
}

function makeClient(overrides = {}) {
  const events = [];
  const sleeps = [];
  let now = overrides.now ?? 0;
  const client = createHttpClient({
    fetchImpl: overrides.fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (overrides.advanceClock) now += ms;
    },
    now: () => now,
    generalLimiter: recordingLimiter('general', events),
    priceLimiter: recordingLimiter('price', events),
    timeouts: { general: 1000, price: 2000 },
    attempts: overrides.attempts ?? { general: 10, price: 5 },
    userAgent: 'test-agent',
  });
  return { client, events, sleeps, setNow: (value) => (now = value) };
}

test('getJson returns parsed JSON and acquires the general limiter once', async () => {
  const { client, events } = makeClient({
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://example.test/a');
      assert.match(init.headers['user-agent'], /test-agent/);
      assert.ok(init.signal instanceof AbortSignal);
      return jsonResponse({ ok: true });
    },
  });
  const result = await client.getJson('https://example.test/a');
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(events, ['general']);
});

test('429 with Retry-After seconds sleeps that delay plus 250ms and retries', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: 'rate_limited' }, 429, { 'Retry-After': '2' })
        : jsonResponse({ ok: true });
    },
  });
  assert.deepEqual(await client.getJson('https://example.test/a'), { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2250]);
});

test('429 with Retry-After as an HTTP date sleeps date minus now plus 250ms', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient({
    now: 10_000,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: 'rate_limited' }, 429, {
            'Retry-After': 'Thu, 01 Jan 1970 00:00:20 GMT',
          })
        : jsonResponse({ ok: true });
    },
  });
  await client.getJson('https://example.test/a');
  assert.deepEqual(sleeps, [10_250]);
});

test('429 without Retry-After sleeps 60s plus 250ms', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? jsonResponse({}, 429) : jsonResponse({ ok: true });
    },
  });
  await client.getJson('https://example.test/a');
  assert.deepEqual(sleeps, [60_250]);
});

test('5xx retries with exponential backoff', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? jsonResponse({}, 503) : jsonResponse({ ok: true });
    },
  });
  await client.getJson('https://example.test/a');
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1000]);
});

test('network rejection retries with backoff', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return jsonResponse({ ok: true });
    },
  });
  await client.getJson('https://example.test/a');
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1000]);
});

test('malformed JSON retries with backoff', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('{"truncated":', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return jsonResponse({ ok: true });
    },
  });
  await client.getJson('https://example.test/a');
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1000]);
});

test('400 fails immediately without retry', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ error: 'bad request' }, 400);
    },
  });
  await assert.rejects(client.getJson('https://example.test/a'), /HTTP 400.*bad request/s);
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('general attempt cap throws after 10 calls', async () => {
  let calls = 0;
  const { client } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({}, 500);
    },
  });
  await assert.rejects(
    client.getJson('https://example.test/a'),
    /HTTP 500 for https:\/\/example\.test\/a after 10 attempts/,
  );
  assert.equal(calls, 10);
});

test('price attempt cap throws after 5 calls', async () => {
  let calls = 0;
  const { client } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({}, 500);
    },
  });
  await assert.rejects(
    client.getJson('https://example.test/price', { kind: 'price' }),
    /after 5 attempts/,
  );
  assert.equal(calls, 5);
});

test('price kind acquires general then price limiter on every attempt including retries', async () => {
  let calls = 0;
  const { client, events } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? jsonResponse({}, 429) : jsonResponse({ ok: true });
    },
  });
  await client.getJson('https://example.test/price', { kind: 'price' });
  assert.deepEqual(events, ['general', 'price', 'general', 'price']);
});

test('unknown kind is rejected', async () => {
  const { client } = makeClient({ fetchImpl: async () => jsonResponse({}) });
  await assert.rejects(client.getJson('https://example.test/a', { kind: 'other' }), /kind/);
});
