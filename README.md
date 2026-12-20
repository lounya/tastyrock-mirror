# TastyRock mirror

Public bulk mirror of TastyRock's catalog metadata and latest prices for every game it tracks.

**[Data by TastyRock](https://tastyrock.com/projects/marketplace/api)** - unofficial project, not affiliated with TastyRock or Valve.

## What is here

Two datasets, each reachable through a stable manifest URL:

| Dataset | Manifest | Refresh |
| --- | --- | --- |
| Catalog metadata | <https://raw.githubusercontent.com/lounya/tastyrock-mirror/catalog-live/manifest.json> | Weekly (Sunday, 03:17 UTC) |
| Latest prices (USD) | <https://raw.githubusercontent.com/lounya/tastyrock-mirror/prices-live/manifest.json> | Every 10 minutes |

Each manifest lists every game with its asset file, SHA-256, byte sizes, item count, and timestamps. Payloads are immutable GitHub Release assets (`catalog` and `prices` releases). The two branches above contain only `manifest.json` and are updated with an atomic force-push.

### Catalog metadata

- One gzip JSONL file per game: `catalog-{snapshot_id}-{appid}.jsonl.gz`, sorted by `market_hash_name`.
- Every field from `/api/public/catalog` except keys matching `/price/i`: `appid`, `icon`, `item_type`, `market_hash_name`, `name`, `sellers`, `updated_at`, `volume`. Unknown future non-price fields are kept.
- Live catalog pages can change during a long crawl. Pages overlap to tolerate drift, and the item-name set is reconciled against one atomic `/api/public/prices/{appid}` response per game: missing names are looked up through catalog search, removed names are dropped, and price fields from that check are never copied into catalog assets.
- Icons are metadata keys only; no images are mirrored.

### Latest prices

- One gzip JSONL file per game: `prices-{snapshot_id}-{appid}.jsonl.gz`, sorted by `market_hash_name`.
- Item fields are stored as returned: `market_hash_name`, `price_cents`, `volume`, `updated_at`, and sometimes `sellers`; future fields are kept.
- Top-level fields other than `notice` and `items` are preserved in the manifest under `source_fields` (`appid`, `currency`, `generated_at`, `count`).
- Only `USD` responses are published. A run is a sequence of per-game snapshots, not one upstream-atomic instant: see each game's `fetched_at` and `source_fields.generated_at`.
- Some items have no current price data and come back without `price_cents` and/or `volume`; they are stored exactly as returned.
- No price history: only the current and previous snapshots exist.

Not mirrored: listings, stores, items on sale, market reports, race data, per-item detail endpoints, and seller identities.

## Reading the mirror

```js
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const MANIFEST_URL =
  'https://raw.githubusercontent.com/lounya/tastyrock-mirror/catalog-live/manifest.json';

const manifest = await (await fetch(MANIFEST_URL)).json();
const entry = manifest.games['570'];

const response = await fetch(entry.download_url);
if (!response.ok) throw new Error(`asset download failed: ${response.status}`);
const bytes = Buffer.from(await response.arrayBuffer());

const digest = createHash('sha256').update(bytes).digest('hex');
if (digest !== entry.sha256) throw new Error('checksum mismatch');

const items = gunzipSync(bytes).toString('utf8').trim().split('\n').map(JSON.parse);
console.log(manifest.snapshot_id, items.length, items[0]);
```

Manifest fields:

- Common: `schema_version` (`1`), `dataset`, `source`, `source_url`, `attribution`, `disclaimer`, `snapshot_id`, `fetched_at`, `games`.
- Every game: `appid`, `count`, `file`, `download_url`, `sha256`, `compressed_bytes`, `uncompressed_bytes`.
- Catalog games add `source_items` and `source_updated_at`.
- Prices games add per-game `fetched_at` and `source_fields`.

`snapshot_id` has the form `YYYYMMDDTHHMMSSZ-<run id>`. Checksums are lowercase hex SHA-256 of the exact compressed asset bytes.

### Retries and caching

- New assets are uploaded before the manifest pointer moves, so a manifest never points at a missing new asset.
- The current and previous snapshots are kept during cleanup. A cached manifest can still reference an asset that was just removed.
- On a failed download, 404, or checksum mismatch, refetch the manifest with `cache-control: no-cache` and a cache-busting query string (for example `?t=<timestamp>`), then retry from the fresh manifest. `raw.githubusercontent.com` can return a cached manifest for several minutes after an update.

## How it runs

- GitHub Actions on `ubuntu-latest`, no secrets beyond `GITHUB_TOKEN`.
- Catalog: weekly on Sunday at 03:17 UTC. Prices: every 10 minutes. Both support manual dispatch.
- The catalog job keeps ~10% page overlap over the ~4-hour sweep and caps whole-game price checks at one per rolling minute (one name-check per game, plus planning snapshots for planned-query games).
- Catalog and prices use separate concurrency groups (`tastyrock-catalog`, `tastyrock-prices`) so a weekly catalog refresh does not block price updates. Each group still coalesces duplicate pending runs within its dataset. Scheduled runs are best-effort and may be delayed; trust the manifest `fetched_at` rather than the schedule.
- Optional external pinger: `infra/prices-pinger` is a Cloudflare Worker Cron Trigger that calls `workflow_dispatch` for prices every 10 minutes; see its README for secret setup, deploy, and rotation.
- GitHub disables scheduled workflows after 60 days without repository activity. Weekly catalog runs normally prevent that; if schedules stop, re-enable them in the Actions tab or run manually.
- Each release keeps the current and previous snapshots. Older assets are deleted after the new manifest pointer is live.
- Catalog and price snapshots refresh on different schedules, so `volume`, `sellers`, and `updated_at` may differ between the two datasets.

## Local development

Node 22 or later, no dependencies.

```sh
npm test
node scripts/refresh.mjs catalog   # writes out/catalog/
node scripts/refresh.mjs prices    # writes out/prices/
```

Local runs only write files under `out/`. Publishing happens through the workflows with `--publish`, which needs `GITHUB_TOKEN` and `GITHUB_REPOSITORY`.

Environment overrides:

| Variable | Default | Meaning |
| --- | --- | --- |
| `TASTYROCK_BASE_URL` | `https://tastyrock.com` | API base URL |
| `TASTYROCK_RATE_PER_MIN` | `45` | General requests per rolling minute (1-50); prices runs are capped at `min(TASTYROCK_RATE_PER_MIN, 10)` general requests/min, and whole-game price downloads are capped at 1 per rolling minute for catalog and 9 per rolling minute with 7 s minimum spacing for prices |
| `TASTYROCK_OUT_DIR` | `out` | Local output directory |
| `SNAPSHOT_ID` | generated | Override snapshot ID for local testing |
| `ALLOW_GAME_REMOVAL` | unset | Set to `1` to publish when a previously published game disappears from discovery |
| `ALLOW_EMPTY_GAMES` | unset | Set to `1` to allow games with zero items |
| `TASTYROCK_GAMES` | unset | Comma-separated appids for local smoke runs only; rejected with `--publish` |

## Removal requests

Data belongs to TastyRock, Valve, and game contributors and is mirrored with attribution. If TastyRock or Valve asks for removal, the data or the whole repository will be removed or made private.
