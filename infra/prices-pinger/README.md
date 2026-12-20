# TastyRock prices pinger

Cloudflare Worker with a Cron Trigger every 10 minutes. It calls GitHub's `workflow_dispatch` API for `prices.yml` on `main` in `lounya/tastyrock-mirror`, so price refreshes do not depend only on GitHub's scheduled workflow trigger. The GitHub schedule stays enabled as a fallback; duplicates coalesce through the `tastyrock-prices` concurrency group.

The Worker has no public HTTP route (`workersDev: false`, `previewUrls: false`). `GITHUB_TOKEN` is required and exists only as a Cloudflare secret.

This project uses the `cf` CLI (`cf@1.2.0`, Node >=22.19.0). `cf` delegates bundling to Wrangler, so `wrangler` stays pinned as a devDependency only for the build step; use `cf` for all commands. Run commands below from `infra/prices-pinger`.

## Create the GitHub token

Create a fine-grained personal access token:

- Repository access: only `lounya/tastyrock-mirror`.
- Permission: `Actions: write`.
- Set an expiration date.

Never paste the token into source, tests, docs, or chat. Never pass it as a CLI argument, through `--text`, `--secrets-file`, `--body`, piped stdin, shell or process environment variables, or a file. Do not put it in `.dev.vars`, `.env*`, `cloudflare.config.ts`, or shell history.

## First deploy (secret bootstrap)

Cloudflare does not let you deploy a brand-new Worker with a required secret that does not exist yet, and it does not let you add a secret to a Worker that does not exist. Bootstrap the Worker once:

1. Install local dependencies and check Cloudflare auth:

   ```sh
   npm ci
   npx cf auth login
   npx cf auth whoami
   ```

2. Temporarily replace `cloudflare.config.ts` with a phase-1 config that creates the Worker without a cron trigger or required secret binding. Do not commit this temporary file:

   ```ts
   import { defineConfig } from "cf/config";

   export default defineConfig({
     worker: {
       name: "tastyrock-prices-pinger",
       compatibilityDate: "2026-12-20",
       entrypoint: "src/index.js",
       workersDev: false,
       previewUrls: false,
       observability: { enabled: true },
     },
   });
   ```

3. Create the Worker with no trigger:

   ```sh
   npx cf deploy
   git checkout -- cloudflare.config.ts
   ```

4. In your own terminal, set the secret at the masked prompt:

   ```sh
   npx cf workers secrets update GITHUB_TOKEN --worker tastyrock-prices-pinger --type secret_text
   ```

   The prompt says `Enter value for --text`; paste the GitHub PAT there and press Enter. Never pass `--text` on the command line, and never pipe the value through stdin. Verify the name only:

   ```sh
   npx cf workers secrets list --worker tastyrock-prices-pinger
   ```

5. Deploy the final committed config. It validates that remote `GITHUB_TOKEN` exists, preserves it, and activates the `*/10 * * * *` trigger:

   ```sh
   npx cf deploy
   ```

Cloudflare requires the account to have a `workers.dev` subdomain before it accepts cron triggers, even when this Worker has `workersDev: false`. If `cf deploy` fails with code `10063`, open Cloudflare Dashboard -> Workers & Pages once to create the account subdomain (this account uses `lounya-tastyrock`), then rerun `npx cf deploy`. The Worker itself remains non-public because `workersDev` and `previewUrls` are false.

After the Worker and secret exist, routine deploys need only:

```sh
npx cf deploy --dry-run
npx cf deploy
```

## Routine commands

- Build check without deploying: `npx cf deploy --dry-run`
- Deploy: `npx cf deploy`
- Tail logs: `npx cf observability tail --worker tastyrock-prices-pinger`
- Auth status: `npx cf auth whoami`
- Logout and remove local Cloudflare credentials: `npx cf auth logout`
- Secret names (never values): `npx cf workers secrets list --worker tastyrock-prices-pinger`

## Local checks

Worker tests are dependency-free and run through root `npm test`. Locally that discovers all 107 tests (99 root + 8 Worker). In CI, `catalog.yml` checks out the full repository and runs all 107 tests, while `prices.yml` sparse-checkouts `scripts`, `test`, `package.json`, and `.github` and runs the 99 root tests.

```sh
npm test
npx cf deploy --dry-run
env -u GITHUB_TOKEN npx cf dev -- --test-scheduled
curl "http://localhost:8787/cdn-cgi/local/scheduled?format=json"
```

Use only a fake/invalid token for local dev, for example `GITHUB_TOKEN=invalid-local-test-token` in gitignored `.dev.vars`. Never put a real token, even a short-lived one, in `.dev.vars`, `.env*`, or the shell environment. `cf dev` reads `.dev.vars`, `.env` files, and `process.env`, so `env -u GITHUB_TOKEN` keeps a real shell token out. With a fake token, the local scheduled call should show a GitHub 401 error path and `"noRetry": true` in the JSON response. There is no automatic retry; the next 10-minute cron tick is the retry.

`.cloudflare/` (cf state and generated types), `.wrangler/` (bundler cache), `.dev.vars*`, `.env*`, `dist/`, `node_modules/`, and `*.log` are gitignored.

## Verify after deploy

- `npx cf workers secrets list --worker tastyrock-prices-pinger` still lists only secret names/metadata, including `GITHUB_TOKEN`.
- Inspect deployed details with `npx cf workers get tastyrock-prices-pinger`. If CLI output omits routes or triggers, check Cloudflare Dashboard -> Workers & Pages -> `tastyrock-prices-pinger` -> Settings -> Domains & Routes and Triggers. Confirm `workers.dev` is disabled, preview URLs are disabled, there are no custom routes, and the scheduled trigger is `*/10 * * * *`.
- Cron changes can take up to 15 minutes to propagate, and the first tick can take another 10 minutes. Check over a couple of ticks. `cf observability tail` streams until interrupted, so run it with a timeout around expected tick times; the Worker logs only errors, so expect scheduled invocation events without error messages and no token values:

  ```sh
  timeout 30 npx cf observability tail --worker tastyrock-prices-pinger
  gh run list --workflow=prices.yml --event workflow_dispatch --limit 5
  ```

- Confirm the published prices manifest advances. `raw.githubusercontent.com` can serve a cached manifest for several minutes, so add a cache-busting query string:

  ```sh
  curl -sS "https://raw.githubusercontent.com/lounya/tastyrock-mirror/prices-live/manifest.json?t=$(date +%s)" | python3 -c 'import json,sys; m=json.load(sys.stdin); print(m["fetched_at"], m["snapshot_id"])'
  ```

  The GitHub `schedule` fallback shares the same 10-minute cadence, and pending runs coalesce through the concurrency group, so do not rely on one exact run ID.

## Rotation and leaks

Rotation:

1. Create a new fine-grained PAT with the same scope and `Actions: write`.
2. In your own terminal, run `npx cf workers secrets update GITHUB_TOKEN --worker tastyrock-prices-pinger --type secret_text` and enter the new token at the masked prompt.
3. Confirm a successful dispatch with `npx cf observability tail` or `gh run list`.
4. Revoke the old PAT in GitHub.

If a token leaks, revoke the PAT in GitHub first, then replace the Cloudflare secret with a new token. Never commit the leaked value.

## Cloudflare login artifact

`npx cf auth login` stores Cloudflare OAuth locally in the Cloudflare config directory (for example `~/.config/cloudflare/` on this machine). `npx cf auth logout` removes it. If using a `CLOUDFLARE_API_TOKEN` environment variable instead, keep it least-privilege and pass it through the environment, never shell history.
