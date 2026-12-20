import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './lib/config.mjs';
import { createPriceLimiter, createRollingLimiter } from './lib/rate.mjs';
import { createHttpClient } from './lib/http.mjs';
import {
  fetchCatalogForGame,
  fetchGamePrices,
  fetchGamesList,
} from './lib/api.mjs';
import {
  POINTER_BRANCHES,
  buildAsset,
  buildCatalogManifest,
  buildPricesManifest,
  formatTimestamp,
} from './lib/output.mjs';
import {
  isSnapshotId,
  validateCatalogManifest,
  validatePricesManifest,
} from './lib/manifest.mjs';
import { createGitHubClient } from './lib/github.mjs';
import { publishSnapshot } from './lib/publish.mjs';

export function resolveLimiterConfig(dataset, config) {
  if (dataset === 'catalog') {
    return {
      generalPerMin: config.ratePerMin,
      price: { limit: 1, windowMs: 60_000, minIntervalMs: 0 },
    };
  }
  return {
    generalPerMin: Math.min(config.ratePerMin, 10),
    price: {
      limit: config.pricesPerMin,
      windowMs: 60_000,
      minIntervalMs: config.pricesSpacingMs,
    },
  };
}

const defaultFs = { mkdir, writeFile };
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function validatorFor(dataset) {
  return dataset === 'catalog' ? validateCatalogManifest : validatePricesManifest;
}

export async function run({
  dataset,
  env = process.env,
  fetchImpl = fetch,
  sleep = realSleep,
  now = Date.now,
  log = console.log,
  publish = false,
  outDir,
  github,
  fs = defaultFs,
}) {
  if (dataset !== 'catalog' && dataset !== 'prices') {
    throw new Error(`Unknown dataset: ${dataset} (expected catalog or prices)`);
  }
  const config = loadConfig(env, now);

  if (publish) {
    if (!env.GITHUB_REPOSITORY) {
      throw new Error('--publish requires GITHUB_REPOSITORY');
    }
    if (!env.GITHUB_TOKEN) {
      throw new Error('--publish requires GITHUB_TOKEN');
    }
    if (config.gameFilter) {
      throw new Error('TASTYROCK_GAMES is not allowed with --publish');
    }
  }

  const limits = resolveLimiterConfig(dataset, config);
  const generalLimiter = createRollingLimiter({
    limit: limits.generalPerMin,
    windowMs: 60_000,
    now,
    sleep,
  });
  const priceLimiter = createPriceLimiter({
    ...limits.price,
    now,
    sleep,
  });
  const client = createHttpClient({
    fetchImpl,
    sleep,
    now,
    generalLimiter,
    priceLimiter,
    timeouts: config.timeouts,
    attempts: config.attempts,
    userAgent: config.userAgent,
  });

  const gh = publish
    ? github ?? createGitHubClient({ token: config.token, owner: config.owner, repo: config.repo })
    : null;

  const discovered = await fetchGamesList(client, { baseUrl: config.baseUrl });
  let games = discovered;
  if (config.gameFilter) {
    const byAppid = new Map(discovered.map((game) => [game.appid, game]));
    games = config.gameFilter.map((appid) => {
      const game = byAppid.get(appid);
      if (!game) {
        throw new Error(`TASTYROCK_GAMES appid ${appid} was not returned by /catalog/games`);
      }
      return game;
    });
  }

  let previousManifest = null;
  if (publish) {
    previousManifest = await gh.readManifest(POINTER_BRANCHES[dataset]);
    if (previousManifest !== null) {
      validatorFor(dataset)(previousManifest, { allowEmptyGames: true });
      const discoveredIds = new Set(games.map((game) => game.appid));
      const missing = Object.keys(previousManifest.games)
        .map(Number)
        .filter((appid) => !discoveredIds.has(appid));
      if (missing.length > 0 && !config.allowGameRemoval) {
        throw new Error(
          `Previously published games missing from discovery: ${missing.join(', ')} (set ALLOW_GAME_REMOVAL=1 to override)`,
        );
      }
    }
  }

  const snapshotId = config.snapshotId ?? `${formatTimestamp(now())}-${config.runId}`;
  if (!isSnapshotId(snapshotId)) {
    throw new Error(`Invalid snapshot ID: ${snapshotId}`);
  }

  const gamesForManifest = [];
  const assetsByAppid = {};
  let totalItems = 0;

  for (const game of games) {
    if (dataset === 'catalog') {
      const items = await fetchCatalogForGame(client, game.appid, {
        baseUrl: config.baseUrl,
        now,
      });
      if (items.length === 0 && !config.allowEmptyGames) {
        throw new Error(
          `Game ${game.appid} returned 0 catalog items (set ALLOW_EMPTY_GAMES=1 to override)`,
        );
      }
      const asset = buildAsset({ dataset, snapshotId, appid: game.appid, items });
      assetsByAppid[String(game.appid)] = asset;
      gamesForManifest.push({
        appid: game.appid,
        count: asset.count,
        sourceItems: game.items,
        sourceUpdatedAt: game.updated_at,
      });
      totalItems += asset.count;
    } else {
      const response = await fetchGamePrices(client, game.appid, {
        baseUrl: config.baseUrl,
        now,
      });
      if (response.items.length === 0 && !config.allowEmptyGames) {
        throw new Error(
          `Game ${game.appid} returned 0 price items (set ALLOW_EMPTY_GAMES=1 to override)`,
        );
      }
      const asset = buildAsset({
        dataset,
        snapshotId,
        appid: game.appid,
        items: response.items,
      });
      assetsByAppid[String(game.appid)] = asset;
      gamesForManifest.push({
        appid: game.appid,
        count: asset.count,
        fetchedAt: response.fetched_at,
        sourceFields: response.source_fields,
      });
      totalItems += asset.count;
    }
  }

  const fetchedAt = new Date(now()).toISOString();
  const manifest =
    dataset === 'catalog'
      ? buildCatalogManifest({
          snapshotId,
          fetchedAt,
          owner: config.owner,
          repo: config.repo,
          games: gamesForManifest,
          assets: assetsByAppid,
        })
      : buildPricesManifest({
          snapshotId,
          fetchedAt,
          owner: config.owner,
          repo: config.repo,
          games: gamesForManifest,
          assets: assetsByAppid,
        });
  validatorFor(dataset)(manifest, { allowEmptyGames: config.allowEmptyGames });

  if (publish) {
    const result = await publishSnapshot({
      dataset,
      manifest,
      assets: Object.values(assetsByAppid).map((asset) => ({
        fileName: asset.fileName,
        bytes: asset.bytes,
      })),
      github: gh,
      previousManifest,
      allowEmptyGames: config.allowEmptyGames,
      log,
    });
    log(
      `[${dataset}] snapshot ${snapshotId}: ${games.length} games, ${totalItems} items, uploaded ${result.uploaded}, deleted ${result.deleted}`,
    );
    return { manifest, assets: assetsByAppid, ...result };
  }

  const dir = outDir ?? config.outDir;
  const datasetDir = join(dir, dataset);
  await fs.mkdir(datasetDir, { recursive: true });
  for (const asset of Object.values(assetsByAppid)) {
    await fs.writeFile(join(datasetDir, asset.fileName), asset.bytes);
  }
  await fs.writeFile(join(datasetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  log(`[${dataset}] snapshot ${snapshotId}: ${games.length} games, ${totalItems} items written to ${datasetDir}`);
  return { manifest, assets: assetsByAppid, uploaded: 0, deleted: 0 };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const dataset = argv.find((arg) => !arg.startsWith('--'));
  const publish = argv.includes('--publish');
  if (!dataset) {
    throw new Error('Usage: node scripts/refresh.mjs <catalog|prices> [--publish]');
  }
  return run({ dataset, env, publish, sleep: realSleep, now: Date.now });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
