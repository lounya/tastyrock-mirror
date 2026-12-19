import { sha256Hex } from './output.mjs';

const API_VERSION = '2022-11-28';

function verifyAsset(asset, bytes, label) {
  if (!asset || typeof asset !== 'object') {
    throw new Error(`${label}: GitHub returned no asset object`);
  }
  if (asset.size !== bytes.length) {
    throw new Error(
      `${label}: size mismatch (stored ${asset.size}, expected ${bytes.length})`,
    );
  }
  if (asset.digest !== undefined && asset.digest !== null) {
    const expected = `sha256:${sha256Hex(bytes)}`;
    if (asset.digest !== expected) {
      throw new Error(`${label}: digest mismatch (stored ${asset.digest}, expected ${expected})`);
    }
  }
  return asset;
}

export function createGitHubClient({
  fetchImpl = fetch,
  token,
  owner,
  repo,
  apiBase = 'https://api.github.com',
  uploadBase = 'https://uploads.github.com',
}) {
  if (!token) throw new Error('createGitHubClient requires a token');
  if (!owner || !repo) throw new Error('createGitHubClient requires owner and repo');

  const baseHeaders = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': API_VERSION,
  };

  async function send(method, pathOrUrl, { jsonBody, rawBody, headers = {} } = {}) {
    const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${apiBase}${pathOrUrl}`;
    const finalHeaders = { ...baseHeaders, ...headers };
    const init = { method, headers: finalHeaders };
    if (rawBody !== undefined) {
      init.body = rawBody;
    } else if (jsonBody !== undefined) {
      finalHeaders['content-type'] = 'application/json';
      init.body = JSON.stringify(jsonBody);
    }
    try {
      return await fetchImpl(url, init);
    } catch (error) {
      throw new Error(`GitHub ${method} ${pathOrUrl} failed: ${error.message}`, {
        cause: error,
      });
    }
  }

  async function errorFrom(response, method, path) {
    const text = await response.text().catch(() => '');
    return new Error(
      `GitHub ${method} ${path} failed with HTTP ${response.status}: ${text.slice(0, 300)}`,
    );
  }

  async function readManifest(branch) {
    const path = `/repos/${owner}/${repo}/contents/manifest.json?ref=${encodeURIComponent(branch)}`;
    const response = await send('GET', path);
    if (response.status === 404) return null;
    if (!response.ok) throw await errorFrom(response, 'GET', path);
    const body = await response.json();
    if (typeof body.content !== 'string') {
      throw new Error(`GitHub contents response for ${branch} has no content`);
    }
    const text = Buffer.from(body.content.replace(/\n/g, ''), 'base64').toString('utf8');
    return JSON.parse(text);
  }

  async function ensureRelease(tag, body) {
    const tagPath = `/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`;
    const response = await send('GET', tagPath);
    if (response.status === 404) {
      const createPath = `/repos/${owner}/${repo}/releases`;
      const created = await send('POST', createPath, {
        jsonBody: { tag_name: tag, name: tag, body },
      });
      if (!created.ok) throw await errorFrom(created, 'POST', createPath);
      const release = await created.json();
      return release.id;
    }
    if (!response.ok) throw await errorFrom(response, 'GET', tagPath);
    const release = await response.json();
    if (release.body !== body) {
      const patchPath = `/repos/${owner}/${repo}/releases/${release.id}`;
      const patched = await send('PATCH', patchPath, { jsonBody: { body } });
      if (!patched.ok) throw await errorFrom(patched, 'PATCH', patchPath);
    }
    return release.id;
  }

  async function listReleaseAssets(releaseId) {
    const all = [];
    for (let page = 1; ; page += 1) {
      const path = `/repos/${owner}/${repo}/releases/${releaseId}/assets?per_page=100&page=${page}`;
      const response = await send('GET', path);
      if (!response.ok) throw await errorFrom(response, 'GET', path);
      const data = await response.json();
      if (!Array.isArray(data)) {
        throw new Error(`GitHub assets response for release ${releaseId} is not an array`);
      }
      for (const asset of data) {
        all.push({
          id: asset.id,
          name: asset.name,
          size: asset.size,
          digest: asset.digest ?? null,
        });
      }
      if (data.length < 100) break;
    }
    return all;
  }

  async function listAssets(tag) {
    const path = `/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`;
    const response = await send('GET', path);
    if (response.status === 404) return [];
    if (!response.ok) throw await errorFrom(response, 'GET', path);
    const release = await response.json();
    return listReleaseAssets(release.id);
  }

  async function uploadAsset(releaseId, fileName, bytes) {
    const path = `${uploadBase}/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(fileName)}`;
    const response = await send('POST', path, {
      rawBody: bytes,
      headers: {
        'content-type': 'application/gzip',
        'content-length': String(bytes.length),
      },
    });
    if (response.ok) {
      const asset = await response.json();
      verifyAsset(asset, bytes, `upload ${fileName}`);
      return asset;
    }
    if (response.status === 422) {
      const text = await response.text().catch(() => '');
      if (text.includes('already_exists')) {
        const existing = (await listReleaseAssets(releaseId)).find(
          (asset) => asset.name === fileName,
        );
        if (!existing) {
          throw new Error(`Asset ${fileName} reported already_exists but was not found`);
        }
        verifyAsset(existing, bytes, `existing asset ${fileName}`);
        return existing;
      }
      throw new Error(`GitHub POST ${path} failed with HTTP 422: ${text.slice(0, 300)}`);
    }
    throw await errorFrom(response, 'POST', path);
  }

  async function deleteAsset(id) {
    const path = `/repos/${owner}/${repo}/releases/assets/${id}`;
    const response = await send('DELETE', path);
    if (response.status === 404 || response.ok) return;
    throw await errorFrom(response, 'DELETE', path);
  }

  async function pushPointer(branch, content, message) {
    const blobPath = `/repos/${owner}/${repo}/git/blobs`;
    const blobResponse = await send('POST', blobPath, {
      jsonBody: { content, encoding: 'utf-8' },
    });
    if (!blobResponse.ok) throw await errorFrom(blobResponse, 'POST', blobPath);
    const blob = await blobResponse.json();

    const treePath = `/repos/${owner}/${repo}/git/trees`;
    const treeResponse = await send('POST', treePath, {
      jsonBody: {
        tree: [{ path: 'manifest.json', mode: '100644', type: 'blob', sha: blob.sha }],
      },
    });
    if (!treeResponse.ok) throw await errorFrom(treeResponse, 'POST', treePath);
    const tree = await treeResponse.json();

    const commitPath = `/repos/${owner}/${repo}/git/commits`;
    const commitResponse = await send('POST', commitPath, {
      jsonBody: { message, tree: tree.sha, parents: [] },
    });
    if (!commitResponse.ok) throw await errorFrom(commitResponse, 'POST', commitPath);
    const commit = await commitResponse.json();

    const refPath = `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`;
    const refResponse = await send('PATCH', refPath, {
      jsonBody: { sha: commit.sha, force: true },
    });
    if (refResponse.status === 422 || refResponse.status === 404) {
      const createPath = `/repos/${owner}/${repo}/git/refs`;
      const created = await send('POST', createPath, {
        jsonBody: { ref: `refs/heads/${branch}`, sha: commit.sha },
      });
      if (!created.ok) throw await errorFrom(created, 'POST', createPath);
    } else if (!refResponse.ok) {
      throw await errorFrom(refResponse, 'PATCH', refPath);
    }
    return commit.sha;
  }

  return {
    readManifest,
    ensureRelease,
    uploadAsset,
    listAssets,
    deleteAsset,
    pushPointer,
  };
}
