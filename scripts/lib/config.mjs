const DEFAULT_BASE_URL = 'https://tastyrock.com';
const DEFAULT_OWNER = 'lounya';
const DEFAULT_REPO = 'tastyrock-mirror';
const SNAPSHOT_ID_RE = /^\d{8}T\d{6}Z-\d+$/;

function parseRate(env) {
  const raw = env.TASTYROCK_RATE_PER_MIN ?? '45';
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 50) {
    throw new Error(`TASTYROCK_RATE_PER_MIN must be an integer between 1 and 50, got ${raw}`);
  }
  return value;
}

function parseRepo(env) {
  const raw = env.GITHUB_REPOSITORY;
  if (raw === undefined || raw === '') return { owner: DEFAULT_OWNER, repo: DEFAULT_REPO };
  const parts = raw.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`GITHUB_REPOSITORY must be "owner/repo", got ${raw}`);
  }
  return { owner: parts[0], repo: parts[1] };
}

function parseSnapshotId(env) {
  const raw = env.SNAPSHOT_ID;
  if (raw === undefined || raw === '') return null;
  if (!SNAPSHOT_ID_RE.test(raw)) {
    throw new Error(`SNAPSHOT_ID must match YYYYMMDDTHHMMSSZ-<digits>, got ${raw}`);
  }
  return raw;
}

function parseGameFilter(env) {
  const raw = env.TASTYROCK_GAMES;
  if (raw === undefined || raw === '') return null;
  const seen = new Set();
  const appids = raw.split(',').map((part) => {
    const token = part.trim();
    if (!/^\d+$/.test(token)) {
      throw new Error(`TASTYROCK_GAMES must be comma-separated positive appids, got ${raw}`);
    }
    const value = Number(token);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`TASTYROCK_GAMES appid is not a safe positive integer: ${token}`);
    }
    if (seen.has(value)) {
      throw new Error(`TASTYROCK_GAMES contains duplicate appid ${value}`);
    }
    seen.add(value);
    return value;
  });
  if (appids.length === 0) {
    throw new Error(`TASTYROCK_GAMES must list at least one appid, got ${raw}`);
  }
  return appids;
}

export function loadConfig(env = process.env, now = Date.now) {
  const { owner, repo } = parseRepo(env);
  return {
    baseUrl: env.TASTYROCK_BASE_URL ?? DEFAULT_BASE_URL,
    owner,
    repo,
    token: env.GITHUB_TOKEN || null,
    ratePerMin: parseRate(env),
    pricesPerMin: 9,
    pricesSpacingMs: 7000,
    allowGameRemoval: env.ALLOW_GAME_REMOVAL === '1',
    allowEmptyGames: env.ALLOW_EMPTY_GAMES === '1',
    timeouts: { general: 30_000, price: 120_000 },
    attempts: { general: 10, price: 5 },
    snapshotId: parseSnapshotId(env),
    runId: env.GITHUB_RUN_ID || String(now()),
    outDir: env.TASTYROCK_OUT_DIR || 'out',
    gameFilter: parseGameFilter(env),
    userAgent: 'tastyrock-mirror/1.0',
  };
}
