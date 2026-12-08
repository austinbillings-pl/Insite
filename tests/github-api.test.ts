import assert from 'node:assert/strict';
import test from 'node:test';
import { createGitHubApi, parseGitHubResponse } from '../server/github-api';
import { createGitHubRateLimiter, type GitHubApiResponse } from '../server/github-rate-limit';

function clock(initial = 0) {
  let time = initial;
  const waits: number[] = [];
  return { now: () => time, sleep: async (milliseconds: number) => { waits.push(milliseconds); time += milliseconds; }, waits };
}

function response(status: number, value: unknown, headers: Record<string, string> = {}): GitHubApiResponse {
  return { status, headers, body: JSON.stringify(value) };
}

function quota(remaining = 4900, reset = 3600) {
  return response(200, { resources: { core: { limit: 5000, remaining, reset } } }, {
    'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining),
    'x-ratelimit-reset': String(reset), 'x-ratelimit-resource': 'core',
  });
}

test('CLI responses retain Unicode and body whitespace while parsing final HTTP status and headers', () => {
  const body = '{"source":"café 😀"}\n\n';
  const final = 'HTTP/2.0 200 OK\r\nX-RateLimit-Remaining: 123\r\nContent-Type: application/json\r\n\r\n' + body;
  const parsed = parseGitHubResponse('HTTP/1.1 301 Moved Permanently\r\nLocation: https://api.github.com/new\r\n\r\n' + final);
  assert.deepEqual(parsed, { status: 200, headers: { 'x-ratelimit-remaining': '123', 'content-type': 'application/json' }, body });
  assert.deepEqual(parseGitHubResponse('HTTP/1.1 404 Not Found\nContent-Type: application/json\n\n{}'), {
    status: 404, headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.throws(() => parseGitHubResponse('{"message":"No headers"}'), /without HTTP headers/);
});

test('concurrent imports share quota bootstrap and wait for its reset using the server clock', async () => {
  const timer = clock(1_000_000);
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  const calls: [string, number][] = [];
  const api = createGitHubApi({ limiter, transport: async path => {
    calls.push([path, timer.now()]);
    // /rate_limit can expose quota only in its body. The server's reset is ten
    // seconds away even though this machine's clock differs.
    if (path === 'rate_limit') return response(200, { resources: { core: { limit: 5000, remaining: 0, reset: 110 } } }, { date: new Date(100_000).toUTCString() });
    return response(200, { path }, quota().headers);
  } });
  const firstProgress: string[] = [];
  const secondProgress: string[] = [];
  const values = await Promise.all([
    api.json('repos/first', progress => firstProgress.push(progress.message)),
    api.json('repos/second', progress => secondProgress.push(progress.message)),
  ]);
  assert.deepEqual(values, [{ path: 'repos/first' }, { path: 'repos/second' }]);
  assert.deepEqual(calls, [['rate_limit', 1_000_000], ['repos/first', 1_011_000], ['repos/second', 1_011_000]]);
  for (const progress of [firstProgress, secondProgress]) assert.ok(progress.some(message => /rate limit/i.test(message)));
  assert.deepEqual(timer.waits, [11_000]);
});

test('every import receives waiting progress when the shared quota check itself is rate limited', async () => {
  const timer = clock();
  const progress: string[][] = [[], []];
  let probes = 0;
  const api = createGitHubApi({
    limiter: createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 }),
    transport: async path => {
      if (path === 'rate_limit') return ++probes === 1
        ? response(403, { message: 'API rate limit exceeded' }, quota(0, 10).headers)
        : quota();
      return response(200, { path });
    },
  });
  await Promise.all(progress.map((messages, index) => api.json(`repos/${index}`, value => messages.push(value.message))));
  assert.equal(probes, 2, 'one shared bootstrap retries once for all callers');
  for (const messages of progress) assert.ok(messages.some(message => /rate limit/i.test(message)));
});

test('authentication, permission, and missing-resource errors remain distinct without retries', async () => {
  for (const [status, message] of [[401, /authentication/], [403, /permission/], [404, /could not find/]] as const) {
    const timer = clock();
    const calls: string[] = [];
    const api = createGitHubApi({
      limiter: createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 }),
      transport: async path => {
        calls.push(path);
        return path === 'rate_limit' ? quota() : response(status, { message: 'Resource not accessible' }, quota().headers);
      },
    });
    await assert.rejects(api.json('repos/private'), message);
    assert.deepEqual(calls, ['rate_limit', 'repos/private']);
    assert.deepEqual(timer.waits, []);
  }
});

test('rate-limit failures resume after reset and never become permission errors when retries stop', async () => {
  const timer = clock();
  const calls: [string, number][] = [];
  let charged = 0;
  const api = createGitHubApi({
    limiter: createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 }),
    transport: async path => {
      calls.push([path, timer.now()]);
      if (path === 'rate_limit') return quota(3, 10);
      return ++charged === 1
        ? response(403, { message: 'API rate limit exceeded' }, quota(0, 10).headers)
        : response(200, { complete: true }, quota().headers);
    },
  });
  assert.deepEqual(await api.json('repos/retry'), { complete: true });
  assert.deepEqual(calls, [['rate_limit', 0], ['repos/retry', 0], ['repos/retry', 11_000]]);

  const limited = createGitHubApi({
    limiter: createGitHubRateLimiter({ ...clock(), minimumIntervalMs: 0, maxRetries: 0 }),
    transport: async path => path === 'rate_limit' ? quota() : response(403, { message: 'Secondary rate limit exceeded' }, quota().headers),
  });
  await assert.rejects(limited.json('repos/limited'), error => {
    assert.match((error as Error).message, /rate limit|limiting requests/i);
    assert.doesNotMatch((error as Error).message, /permission/i);
    return true;
  });
});

test('invalid quota bootstrap sends no charged requests and a later attempt can initialize again', async () => {
  for (const invalid of [response(200, {}), response(200, {}, { 'x-ratelimit-remaining': '', 'x-ratelimit-reset': '3600' })]) {
    const timer = clock();
    const calls: string[] = [];
    let bootstraps = 0;
    const api = createGitHubApi({
      limiter: createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 }),
      transport: async path => {
        calls.push(path);
        if (path === 'rate_limit') return ++bootstraps === 1 ? invalid : quota();
        return response(200, { complete: true });
      },
    });
    await assert.rejects(api.json('repos/retry'), /quota/);
    assert.deepEqual(calls, ['rate_limit']);
    assert.deepEqual(await api.json('repos/retry'), { complete: true });
    assert.deepEqual(calls, ['rate_limit', 'rate_limit', 'repos/retry']);
  }
});
