import { ATTRIBUTION, DISCLAIMER, POINTER_BRANCHES, RELEASE_TAGS } from './output.mjs';
import { validateCatalogManifest, validatePricesManifest } from './manifest.mjs';

const ASSET_NAME_RE = /^(catalog|prices)-(\d{8}T\d{6}Z-\d+)-\d+\.jsonl\.gz$/;

function validatorFor(dataset) {
  if (dataset === 'catalog') return validateCatalogManifest;
  if (dataset === 'prices') return validatePricesManifest;
  return null;
}

export async function publishSnapshot({
  dataset,
  manifest,
  assets,
  github,
  previousManifest = null,
  allowEmptyGames = false,
  log = () => {},
}) {
  const validate = validatorFor(dataset);
  if (!validate) throw new Error(`Unknown dataset: ${dataset}`);
  validate(manifest, { allowEmptyGames });
  if (previousManifest !== null && previousManifest !== undefined) {
    validate(previousManifest, { allowEmptyGames: true });
  }

  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  validate(JSON.parse(text), { allowEmptyGames });

  const tag = RELEASE_TAGS[dataset];
  const branch = POINTER_BRANCHES[dataset];
  const releaseBody = `Data by TastyRock (${ATTRIBUTION.url})\n\n${DISCLAIMER}`;

  const releaseId = await github.ensureRelease(tag, releaseBody);
  for (const asset of assets) {
    await github.uploadAsset(releaseId, asset.fileName, asset.bytes);
  }
  await github.pushPointer(branch, text, `Update ${dataset} snapshot manifest`);

  const keep = new Set([manifest.snapshot_id]);
  if (previousManifest?.snapshot_id) keep.add(previousManifest.snapshot_id);

  let deleted = 0;
  try {
    const existing = await github.listAssets(tag);
    for (const asset of existing) {
      const match = ASSET_NAME_RE.exec(asset.name ?? '');
      if (!match || match[1] !== dataset || keep.has(match[2])) continue;
      try {
        await github.deleteAsset(asset.id);
        deleted += 1;
      } catch (error) {
        log(`Cleanup delete failed for ${asset.id} (${asset.name}): ${error.message}`);
      }
    }
  } catch (error) {
    log(`Cleanup failed after pointer update: ${error.message}`);
  }

  return { uploaded: assets.length, deleted };
}
