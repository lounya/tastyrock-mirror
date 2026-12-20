import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { dispatchPrices } from '../src/index.js';

const TOKEN = 'fake-token-for-tests-only';

function response(status, body = null) {
  return new Response(body, { status });
}

test('dispatchPrices posts workflow_dispatch for prices.yml on main and accepts 204', async () => {
  const calls = [];
  const result = await dispatchPrices({ GITHUB_TOKEN: TOKEN }, async (url, init) => {
    calls.push({ url, init });
    return response(204);
  });
  assert.deepEqual(result, { status: 204 });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/lounya/tastyrock-mirror/actions/workflows/prices.yml/dispatches',
  );
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, JSON.stringify({ ref: 'main' }));
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].init.headers.accept, 'application/vnd.github+json');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers['user-agent'], 'tastyrock-prices-pinger');
  assert.equal(calls[0].init.headers['x-github-api-version'], '2022-11-28');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('dispatchPrices accepts 200 run details responses', async () => {
  const result = await dispatchPrices({ GITHUB_TOKEN: TOKEN }, async () =>
    response(200, JSON.stringify({ workflow_run_id: 1 })),
  );
  assert.deepEqual(result, { status: 200 });
});

test('dispatchPrices requires a token without calling fetch', async () => {
  for (const env of [{}, { GITHUB_TOKEN: '' }]) {
    let called = false;
    await assert.rejects(
      dispatchPrices(env, async () => {
        called = true;
        return response(204);
      }),
      /GITHUB_TOKEN secret is not configured/,
    );
    assert.equal(called, false);
  }
});

test('dispatchPrices rejects non-2xx and never includes the token in the error', async () => {
  await assert.rejects(
    dispatchPrices({ GITHUB_TOKEN: TOKEN }, async () =>
      response(401, `bad credentials ${TOKEN}`),
    ),
    (error) => {
      assert.match(error.message, /HTTP 401/);
      assert.ok(!error.message.includes(TOKEN));
      assert.match(error.message, /\[redacted\]/);
      return true;
    },
  );
});

test('dispatchPrices redacts the token before truncating the error body', async () => {
  const prefix = 'x'.repeat(190);
  await assert.rejects(
    dispatchPrices({ GITHUB_TOKEN: TOKEN }, async () =>
      response(500, `${prefix}${TOKEN}`),
    ),
    (error) => {
      assert.match(error.message, /HTTP 500/);
      assert.ok(!error.message.includes(TOKEN));
      assert.ok(!error.message.includes(TOKEN.slice(0, 8)));
      return true;
    },
  );
});

test('dispatchPrices propagates fetch failures', async () => {
  await assert.rejects(
    dispatchPrices({ GITHUB_TOKEN: TOKEN }, async () => {
      throw new Error('network down');
    }),
    /network down/,
  );
});

test('scheduled does not suppress retries on success', async () => {
  const originalFetch = globalThis.fetch;
  let noRetryCalls = 0;
  globalThis.fetch = async () => response(204);
  try {
    await worker.scheduled(
      { noRetry() { noRetryCalls += 1; } },
      { GITHUB_TOKEN: TOKEN },
      {},
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(noRetryCalls, 0);
});

test('scheduled disables retries, logs sanitized error, and rethrows without token', async () => {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const logs = [];
  let noRetryCalls = 0;
  globalThis.fetch = async () => response(422, `invalid ${TOKEN}`);
  console.error = (message) => {
    logs.push(String(message));
  };
  try {
    await assert.rejects(
      worker.scheduled(
        { noRetry() { noRetryCalls += 1; } },
        { GITHUB_TOKEN: TOKEN },
        {},
      ),
      (error) => {
        assert.match(error.message, /HTTP 422/);
        assert.ok(!error.message.includes(TOKEN));
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
  assert.equal(noRetryCalls, 1);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes(TOKEN));
  assert.match(logs[0], /\[redacted\]/);
});
