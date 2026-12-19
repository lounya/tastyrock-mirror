import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createGitHubClient } from '../scripts/lib/github.mjs';

const OWNER = 'lounya';
const REPO = 'tastyrock-mirror';
const TOKEN = 'test-token';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeClient(handler) {
  const calls = [];
  const client = createGitHubClient({
    token: TOKEN,
    owner: OWNER,
    repo: REPO,
    fetchImpl: async (url, init) => {
      const parsed = new URL(url);
      const call = { url: parsed, init, method: init.method };
      calls.push(call);
      return handler(call);
    },
  });
  return { client, calls };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('readManifest decodes base64 content, returns null on 404, and throws on 500', async () => {
  const content = Buffer.from(JSON.stringify({ schema_version: 1 })).toString('base64');
  const { client, calls } = makeClient(({ method, url, init }) => {
    assert.equal(method, 'GET');
    assert.equal(url.pathname, `/repos/${OWNER}/${REPO}/contents/manifest.json`);
    assert.equal(url.searchParams.get('ref'), 'catalog-live');
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    return json({ content, encoding: 'base64' });
  });
  assert.deepEqual(await client.readManifest('catalog-live'), { schema_version: 1 });
  assert.equal(calls.length, 1);

  const missing = makeClient(() => json({ message: 'Not Found' }, 404));
  assert.equal(await missing.client.readManifest('catalog-live'), null);

  const broken = makeClient(() => json({ message: 'boom' }, 500));
  await assert.rejects(broken.client.readManifest('catalog-live'), /500/);
});

test('ensureRelease creates a missing release', async () => {
  const { client, calls } = makeClient(({ method, url, init }) => {
    if (method === 'GET') return json({ message: 'Not Found' }, 404);
    assert.equal(method, 'POST');
    assert.equal(url.pathname, `/repos/${OWNER}/${REPO}/releases`);
    assert.deepEqual(JSON.parse(init.body), {
      tag_name: 'catalog',
      name: 'catalog',
      body: 'Data by TastyRock',
    });
    return json({ id: 42 }, 201);
  });
  assert.equal(await client.ensureRelease('catalog', 'Data by TastyRock'), 42);
  assert.equal(calls.length, 2);
});

test('ensureRelease leaves an up-to-date body alone and patches a changed body', async () => {
  const same = makeClient(() => json({ id: 7, body: 'Data by TastyRock' }));
  assert.equal(await same.client.ensureRelease('catalog', 'Data by TastyRock'), 7);
  assert.equal(same.calls.length, 1);

  const changed = makeClient(({ method, url, init }) => {
    if (method === 'GET') return json({ id: 7, body: 'old' });
    assert.equal(method, 'PATCH');
    assert.equal(url.pathname, `/repos/${OWNER}/${REPO}/releases/7`);
    assert.deepEqual(JSON.parse(init.body), { body: 'new body' });
    return json({ id: 7, body: 'new body' });
  });
  assert.equal(await changed.client.ensureRelease('catalog', 'new body'), 7);
  assert.equal(changed.calls.length, 2);
});

test('uploadAsset posts raw gzip bytes to the uploads host and verifies size and digest', async () => {
  const bytes = Buffer.from([1, 2, 3, 4]);
  const { client, calls } = makeClient(({ method, url, init }) => {
    assert.equal(method, 'POST');
    assert.equal(url.origin, 'https://uploads.github.com');
    assert.equal(url.pathname, `/repos/${OWNER}/${REPO}/releases/42/assets`);
    assert.equal(url.searchParams.get('name'), 'catalog-20261219T183500Z-1-570.jsonl.gz');
    assert.equal(init.headers['content-type'], 'application/gzip');
    assert.equal(init.headers['content-length'], String(bytes.length));
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(init.body, bytes);
    return json(
      {
        id: 9,
        name: 'catalog-20261219T183500Z-1-570.jsonl.gz',
        size: bytes.length,
        digest: `sha256:${sha256(bytes)}`,
      },
      201,
    );
  });
  const asset = await client.uploadAsset(42, 'catalog-20261219T183500Z-1-570.jsonl.gz', bytes);
  assert.equal(asset.id, 9);
  assert.equal(calls.length, 1);
});

test('uploadAsset rejects a stored size or digest mismatch', async () => {
  const bytes = Buffer.from('payload');
  const name = 'prices-20261219T183500Z-1-730.jsonl.gz';

  const wrongSize = makeClient(() => json({ id: 1, name, size: bytes.length + 1 }, 201));
  await assert.rejects(wrongSize.client.uploadAsset(1, name, bytes), /size/i);

  const wrongDigest = makeClient(() =>
    json({ id: 1, name, size: bytes.length, digest: `sha256:${'0'.repeat(64)}` }, 201),
  );
  await assert.rejects(wrongDigest.client.uploadAsset(1, name, bytes), /digest/i);
});

test('uploadAsset treats 422 already_exists as idempotent after verifying the existing asset', async () => {
  const bytes = Buffer.from('payload');
  const name = 'prices-20261219T183500Z-1-730.jsonl.gz';
  const good = {
    id: 10,
    name,
    size: bytes.length,
    digest: `sha256:${sha256(bytes)}`,
  };

  let listPage = 0;
  const { client } = makeClient(({ method, url }) => {
    if (method === 'POST') return json({ message: 'Validation Failed', errors: [{ code: 'already_exists' }] }, 422);
    assert.equal(method, 'GET');
    assert.equal(url.pathname, `/repos/${OWNER}/${REPO}/releases/5/assets`);
    assert.equal(url.searchParams.get('per_page'), '100');
    listPage = Number(url.searchParams.get('page'));
    return json(listPage === 1 ? [good] : [], 200);
  });
  const asset = await client.uploadAsset(5, name, bytes);
  assert.equal(asset.id, 10);
  assert.equal(listPage, 1);

  const missing = makeClient(({ method }) =>
    method === 'POST'
      ? json({ message: 'already_exists' }, 422)
      : json([], 200),
  );
  await assert.rejects(missing.client.uploadAsset(5, name, bytes), /already_exists|missing/i);

  const mismatched = makeClient(({ method }) =>
    method === 'POST'
      ? json({ message: 'already_exists' }, 422)
      : json([{ ...good, size: bytes.length + 5 }], 200),
  );
  await assert.rejects(mismatched.client.uploadAsset(5, name, bytes), /size/i);
});

test('pushPointer creates blob, tree, parentless commit, then force-updates the ref', async () => {
  const order = [];
  const { client } = makeClient(({ method, url, init }) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (url.pathname.endsWith('/git/blobs')) {
      order.push('blob');
      assert.equal(method, 'POST');
      assert.deepEqual(body, { content: 'manifest text\n', encoding: 'utf-8' });
      return json({ sha: 'blob1' }, 201);
    }
    if (url.pathname.endsWith('/git/trees')) {
      order.push('tree');
      assert.equal(method, 'POST');
      assert.deepEqual(body, {
        tree: [
          { path: 'manifest.json', mode: '100644', type: 'blob', sha: 'blob1' },
        ],
      });
      assert.equal('base_tree' in body, false);
      return json({ sha: 'tree1' }, 201);
    }
    if (url.pathname.endsWith('/git/commits')) {
      order.push('commit');
      assert.equal(method, 'POST');
      assert.deepEqual(body, {
        message: 'Update catalog snapshot manifest',
        tree: 'tree1',
        parents: [],
      });
      return json({ sha: 'commit1' }, 201);
    }
    if (url.pathname.endsWith('/git/refs/heads/catalog-live')) {
      order.push('ref');
      assert.equal(method, 'PATCH');
      assert.deepEqual(body, { sha: 'commit1', force: true });
      return json({ ref: 'refs/heads/catalog-live', object: { sha: 'commit1' } });
    }
    throw new Error(`unexpected ${method} ${url}`);
  });

  assert.equal(
    await client.pushPointer('catalog-live', 'manifest text\n', 'Update catalog snapshot manifest'),
    'commit1',
  );
  assert.deepEqual(order, ['blob', 'tree', 'commit', 'ref']);
});

test('pushPointer creates the ref when PATCH returns 422 or 404', async () => {
  for (const status of [422, 404]) {
    let created = null;
    const { client } = makeClient(({ method, url, init }) => {
      if (url.pathname.endsWith('/git/blobs')) return json({ sha: 'b' }, 201);
      if (url.pathname.endsWith('/git/trees')) return json({ sha: 't' }, 201);
      if (url.pathname.endsWith('/git/commits')) return json({ sha: 'c' }, 201);
      if (method === 'PATCH') return json({ message: 'not found' }, status);
      if (method === 'POST' && url.pathname.endsWith('/git/refs')) {
        created = JSON.parse(init.body);
        return json({ ref: created.ref, object: { sha: created.sha } }, 201);
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    assert.equal(await client.pushPointer('prices-live', 'x', 'msg'), 'c');
    assert.deepEqual(created, { ref: 'refs/heads/prices-live', sha: 'c' });
  }
});

test('listAssets returns [] for a missing release and maps paginated assets', async () => {
  const missing = makeClient(() => json({ message: 'Not Found' }, 404));
  assert.deepEqual(await missing.client.listAssets('none'), []);

  const hundred = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    name: `asset-${index + 1}`,
    size: 100 + index,
    digest: `sha256:${String(index).padStart(64, '0')}`,
  }));
  const extra = { id: 101, name: 'asset-101', size: 5, digest: null };
  const pages = [];
  const { client } = makeClient(({ method, url }) => {
    assert.equal(method, 'GET');
    if (url.pathname === `/repos/${OWNER}/${REPO}/releases/tags/catalog`) {
      return json({ id: 77, assets: [] });
    }
    assert.equal(url.pathname, `/repos/${OWNER}/${REPO}/releases/77/assets`);
    assert.equal(url.searchParams.get('per_page'), '100');
    const page = Number(url.searchParams.get('page'));
    pages.push(page);
    return json(page === 1 ? hundred : [extra], 200);
  });
  const assets = await client.listAssets('catalog');
  assert.deepEqual(pages, [1, 2]);
  assert.equal(assets.length, 101);
  assert.deepEqual(assets[0], {
    id: 1,
    name: 'asset-1',
    size: 100,
    digest: `sha256:${'0'.repeat(64)}`,
  });
  assert.deepEqual(assets[100], { id: 101, name: 'asset-101', size: 5, digest: null });
});

test('deleteAsset issues DELETE and tolerates 404', async () => {
  const seen = [];
  const { client } = makeClient(({ method, url }) => {
    seen.push(`${method} ${url.pathname}`);
    if (url.pathname.endsWith('/assets/404')) return new Response(null, { status: 404 });
    return new Response(null, { status: 204 });
  });
  await client.deleteAsset(12);
  await client.deleteAsset(404);
  assert.deepEqual(seen, [
    `DELETE /repos/${OWNER}/${REPO}/releases/assets/12`,
    `DELETE /repos/${OWNER}/${REPO}/releases/assets/404`,
  ]);

  const failing = makeClient(() => json({ message: 'boom' }, 500));
  await assert.rejects(failing.client.deleteAsset(1), /500/);
});
