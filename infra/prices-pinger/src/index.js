const DISPATCH_URL =
  'https://api.github.com/repos/lounya/tastyrock-mirror/actions/workflows/prices.yml/dispatches';

function redactToken(text, token) {
  if (typeof token !== 'string' || token.length === 0) return text;
  return text.split(token).join('[redacted]');
}

export async function dispatchPrices(env, fetchImpl = fetch) {
  const token = env?.GITHUB_TOKEN;
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('GITHUB_TOKEN secret is not configured');
  }

  const response = await fetchImpl(DISPATCH_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'tastyrock-prices-pinger',
      'x-github-api-version': '2022-11-28',
    },
    body: JSON.stringify({ ref: 'main' }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const rawBody = await response.text().catch(() => '');
    const body = redactToken(rawBody, token).slice(0, 200);
    throw new Error(`GitHub dispatch failed with HTTP ${response.status}: ${body}`);
  }

  return { status: response.status };
}

export default {
  async scheduled(controller, env, ctx) {
    try {
      await dispatchPrices(env);
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const message = redactToken(raw, env?.GITHUB_TOKEN);
      console.error(message);
      controller.noRetry();
      throw new Error(message);
    }
  },
};
