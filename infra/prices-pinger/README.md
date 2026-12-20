# TastyRock prices pinger

Cloudflare Worker with a Cron Trigger every 10 minutes. It calls GitHub's `workflow_dispatch` API for `prices.yml` on `main` in `lounya/tastyrock-mirror`, so price refreshes do not depend only on GitHub's scheduled workflow trigger. The GitHub schedule stays enabled as a fallback; duplicates coalesce through the `tastyrock-prices` concurrency group.

The Worker has no public HTTP route (`workers_dev: false`, `preview_urls: false`). `GITHUB_TOKEN` is required at deploy time and exists only as a Cloudflare secret.

## Create the GitHub token

Create a fine-grained personal access token:

- Repository access: only `lounya/tastyrock-mirror`.
- Permission: `Actions: write`.
- Set an expiration date.

Never paste the token into source, tests, docs, or chat. Never pass it as a CLI argument or pipe it via stdin (for example `echo ... | wrangler secret put`). Do not put it in `.dev.vars`, `.env*`, `wrangler.jsonc`, or shell history.

## First deploy

Run from `infra/prices-pinger`:

```sh
npm ci
npx wrangler login
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret list
npx wrangler deploy
npx wrangler tail
```

- `npx wrangler secret put GITHUB_TOKEN` prompts interactively with masked input. It creates and deploys a new Worker version immediately; on a brand-new Worker it prompts to create a draft/stub Worker first. Confirm that prompt.
- `npx wrangler secret list` prints secret names and metadata only, never values. Confirm `GITHUB_TOKEN` is listed.
- Set the secret before deploying so the cron trigger never activates without the token. `npx wrangler deploy` refuses when a required secret is missing and may warn or prompt when overriding a Worker last updated via the script API. Confirm the prompt.
- `npx wrangler tail` streams cron invocations without secret values.

## Local checks

Worker tests are dependency-free and run through root `npm test`. Locally that discovers all 107 tests (99 root + 8 Worker). In CI, `catalog.yml` checks out the full repository and runs all 107 tests, while `prices.yml` sparse-checkouts `scripts`, `test`, `package.json`, and `.github` and runs the 99 root tests.

```sh
npm test
npx wrangler deploy --dry-run --outdir dist
env -u GITHUB_TOKEN npx wrangler dev --test-scheduled
curl "http://localhost:8787/cdn-cgi/local/scheduled?format=json"
```

- `npx wrangler deploy --dry-run --outdir dist` validates and bundles without deploying.
- Use only a fake/invalid token for local dev, for example `GITHUB_TOKEN=invalid-local-test-token` in gitignored `.dev.vars`. Never put a real token, even a short-lived one, in `.dev.vars`, `.env*`, or the shell environment. `wrangler dev` also reads required secrets from `.env` files and `process.env`, so `env -u GITHUB_TOKEN` keeps a real shell token out.
- With a fake token, the local scheduled call should show a GitHub 401 error path and `"noRetry": true` in the JSON response. There is no automatic retry; the next 10-minute cron tick is the retry.

## Verify after deploy

- `npx wrangler secret list` still shows only metadata for `GITHUB_TOKEN`.
- The Worker has no public `workers.dev` route (it is disabled in `wrangler.jsonc` and there are no routes).
- `npx wrangler tail` shows scheduled invocations and no secret values.
- Cron changes can take up to 15 minutes to propagate, and the first tick can take another 10 minutes. Check over a couple of ticks:

```sh
gh run list --workflow=prices.yml --event workflow_dispatch
```

The GitHub `schedule` fallback shares the same 10-minute cadence, and pending runs coalesce through the concurrency group, so do not rely on one exact run ID.

## Rotation and leaks

Rotation:

1. Create a new fine-grained PAT with the same scope and `Actions: write`.
2. Run `npx wrangler secret put GITHUB_TOKEN` and enter the new token interactively.
3. Confirm a successful dispatch in `wrangler tail` or `gh run list`.
4. Revoke the old PAT in GitHub.

If a token leaks, revoke the PAT in GitHub first, then replace the Cloudflare secret with a new token. Never commit the leaked value.

## Cloudflare login artifact

`npx wrangler login` stores Cloudflare OAuth locally in `~/.wrangler` or `~/.config/.wrangler` depending on XDG config. `npx wrangler logout` removes it. If using a `CLOUDFLARE_API_TOKEN` environment variable instead, keep it least-privilege and pass it through the environment, never shell history.
