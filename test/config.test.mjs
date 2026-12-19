import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../scripts/lib/config.mjs';

const NOW = 1_700_000_000_000;

test('defaults', () => {
  const config = loadConfig({}, () => NOW);
  assert.equal(config.baseUrl, 'https://tastyrock.com');
  assert.equal(config.owner, 'lounya');
  assert.equal(config.repo, 'tastyrock-mirror');
  assert.equal(config.token, null);
  assert.equal(config.ratePerMin, 45);
  assert.equal(config.pricesPerMin, 9);
  assert.equal(config.pricesSpacingMs, 7000);
  assert.equal(config.allowGameRemoval, false);
  assert.equal(config.allowEmptyGames, false);
  assert.deepEqual(config.timeouts, { general: 30_000, price: 120_000 });
  assert.deepEqual(config.attempts, { general: 10, price: 5 });
  assert.equal(config.snapshotId, null);
  assert.equal(config.runId, String(NOW));
  assert.equal(config.outDir, 'out');
  assert.equal(config.gameFilter, null);
  assert.equal(config.userAgent, 'tastyrock-mirror/1.0');
});

test('TASTYROCK_RATE_PER_MIN rejects out-of-range and non-integer values', () => {
  for (const value of ['0', '51', '4.5', 'abc', '-1']) {
    assert.throws(
      () => loadConfig({ TASTYROCK_RATE_PER_MIN: value }, () => NOW),
      /TASTYROCK_RATE_PER_MIN/,
      value,
    );
  }
  assert.equal(loadConfig({ TASTYROCK_RATE_PER_MIN: '50' }, () => NOW).ratePerMin, 50);
  assert.equal(loadConfig({ TASTYROCK_RATE_PER_MIN: '1' }, () => NOW).ratePerMin, 1);
});

test('boolean overrides accept only "1"', () => {
  assert.equal(loadConfig({ ALLOW_GAME_REMOVAL: '1' }, () => NOW).allowGameRemoval, true);
  assert.equal(loadConfig({ ALLOW_GAME_REMOVAL: 'true' }, () => NOW).allowGameRemoval, false);
  assert.equal(loadConfig({ ALLOW_EMPTY_GAMES: '1' }, () => NOW).allowEmptyGames, true);
  assert.equal(loadConfig({ ALLOW_EMPTY_GAMES: 'yes' }, () => NOW).allowEmptyGames, false);
});

test('GITHUB_REPOSITORY splits owner and repo', () => {
  const config = loadConfig({ GITHUB_REPOSITORY: 'lounya/other-repo' }, () => NOW);
  assert.equal(config.owner, 'lounya');
  assert.equal(config.repo, 'other-repo');
  assert.throws(() => loadConfig({ GITHUB_REPOSITORY: 'nolash' }, () => NOW), /GITHUB_REPOSITORY/);
  assert.throws(() => loadConfig({ GITHUB_REPOSITORY: 'a/b/c' }, () => NOW), /GITHUB_REPOSITORY/);
});

test('snapshot ID override is validated', () => {
  const config = loadConfig({ SNAPSHOT_ID: '20261219T183500Z-123' }, () => NOW);
  assert.equal(config.snapshotId, '20261219T183500Z-123');
  for (const value of ['2026-12-19', '20261219T183500Z', '20261219T183500Z-x']) {
    assert.throws(() => loadConfig({ SNAPSHOT_ID: value }, () => NOW), /SNAPSHOT_ID/, value);
  }
});

test('runId, outDir, and gameFilter from environment', () => {
  assert.equal(loadConfig({ GITHUB_RUN_ID: '999' }, () => NOW).runId, '999');
  assert.equal(loadConfig({ TASTYROCK_OUT_DIR: '/tmp/x' }, () => NOW).outDir, '/tmp/x');
  assert.deepEqual(
    loadConfig({ TASTYROCK_GAMES: '730, 570' }, () => NOW).gameFilter,
    [730, 570],
  );
  for (const value of ['730,,570', 'abc', '0', '-5', '1.5', '9007199254740993']) {
    assert.throws(() => loadConfig({ TASTYROCK_GAMES: value }, () => NOW), /TASTYROCK_GAMES/, value);
  }
  assert.throws(() => loadConfig({ TASTYROCK_GAMES: '730,730' }, () => NOW), /TASTYROCK_GAMES/);
  assert.equal(loadConfig({ TASTYROCK_GAMES: '' }, () => NOW).gameFilter, null);
});
