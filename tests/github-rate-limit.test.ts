import assert from 'node:assert/strict';
import test from 'node:test';
import { createGitHubRateLimiter, type GitHubApiResponse, type GitHubRateLimitWait } from '../server/github-rate-limit';

function clock(initial = 0) {
  let time = initial;
  const waits: number[] = [];
  return { now: () => time, sleep: async (milliseconds: number) => { waits.push(milliseconds); time += milliseconds; }, waits };
}

function response(status = 200, headers: Record<string, string> = {}, body = '{}'): GitHubApiResponse {
  return { status, headers, body };
}

test('known exhausted quota waits until reset, serializes concurrent requests, and informs every import', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 1000 });
  limiter.observe(response(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '65' }));
  const firstProgress: GitHubRateLimitWait[] = [];
  const secondProgress: GitHubRateLimitWait[] = [];
  const calls: [string, number][] = [];
  const first = limiter.request(async () => { calls.push(['first', timer.now()]); return response(200, { 'x-ratelimit-remaining': '4', 'x-ratelimit-reset': '3600' }); }, progress => firstProgress.push(progress));
  const second = limiter.request(async () => { calls.push(['second', timer.now()]); return response(200); }, progress => secondProgress.push(progress));
  await Promise.all([first, second]);
  assert.deepEqual(calls, [['first', 66_000], ['second', 67_000]]);
  assert.ok(timer.waits.every(wait => wait <= 30_000));
  for (const progress of [firstProgress, secondProgress]) {
    assert.ok(progress.some(item => item.remaining === 0 && item.resetAt === 66_000));
    assert.ok(progress.some(item => item.message.includes('36s')));
  }
});

test('one remaining request is consumed before another request can start', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  limiter.observe(response(200, { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': '10' }));
  const calls: number[] = [];
  await limiter.request(async () => { calls.push(timer.now()); return response(200); });
  await limiter.request(async () => { calls.push(timer.now()); return response(200); });
  assert.deepEqual(calls, [0, 11_000]);
});

test('an exhausted reset permits one probe rather than assuming a full budget without headers', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  limiter.observe(response(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '10' }));
  const calls: number[] = [];
  for (let index = 0; index < 3; index++) {
    await limiter.request(async () => { calls.push(timer.now()); return response(); });
  }
  assert.deepEqual(calls, [11_000, 71_000, 131_000]);
});

test('primary rejection waits for the server reset using its clock rather than the local clock', async () => {
  const timer = clock(1_000_000);
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  const calls: number[] = [];
  const result = await limiter.request(async () => {
    calls.push(timer.now());
    return calls.length === 1
      ? response(403, { Date: new Date(100_000).toUTCString(), 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '110' }, '{"message":"API rate limit exceeded"}')
      : response();
  });
  assert.equal(result.status, 200);
  assert.deepEqual(calls, [1_000_000, 1_011_000]);
});

test('Retry-After seconds and HTTP dates are lower bounds for secondary retries', async () => {
  for (const retry of ['45', new Date(145_000).toUTCString()]) {
    const timer = clock(1_000_000);
    const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
    const calls: number[] = [];
    await limiter.request(async () => {
      calls.push(timer.now());
      return calls.length === 1
        ? response(429, { date: new Date(100_000).toUTCString(), 'retry-after': retry })
        : response();
    });
    assert.deepEqual(calls, [1_000_000, 1_045_000]);
  }
});

test('secondary limits without Retry-After back off exponentially and stop after bounded retries', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0, maxRetries: 2 });
  const calls: number[] = [];
  const result = await limiter.request(async () => {
    calls.push(timer.now());
    return response(403, { 'x-ratelimit-remaining': '100' }, '{"message":"You have exceeded a secondary rate limit"}');
  });
  assert.equal(result.status, 403);
  assert.deepEqual(calls, [0, 60_000, 180_000]);
});

test('the last secondary failure retains its cooldown for imports queued behind it', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0, maxRetries: 0 });
  await limiter.request(async () => response(429, { 'retry-after': '45' }));
  let dispatched = -1;
  await limiter.request(async () => { dispatched = timer.now(); return response(); });
  assert.equal(dispatched, 45_000);
});

test('permission errors are returned immediately and do not turn into retries', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  let calls = 0;
  const denied = await limiter.request(async () => { calls++; return response(403, { 'x-ratelimit-remaining': '100' }, '{"message":"Resource not accessible by integration"}'); });
  assert.equal(denied.status, 403);
  assert.equal(calls, 1);
  assert.deepEqual(timer.waits, []);
});

test('a failed operation releases the shared queue for another import', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  const failure = limiter.request(async () => { throw new Error('CLI failed'); });
  const success = limiter.request(async () => response(200, {}, 'success'));
  await assert.rejects(failure, /CLI failed/);
  assert.equal((await success).body, 'success');
});

test('larger regional quota reports cannot increase a known allowance in the same window', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  limiter.observe(response(200, { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': '10' }));
  limiter.observe(response(200, { 'x-ratelimit-remaining': '100', 'x-ratelimit-reset': '10' }));
  const calls: number[] = [];
  await limiter.request(async () => { calls.push(timer.now()); return response(); });
  await limiter.request(async () => { calls.push(timer.now()); return response(); });
  assert.deepEqual(calls, [0, 11_000]);
});

test('an older regional reset cannot increase allowance or move its reset earlier', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  limiter.observe(response(200, { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': '10' }));
  limiter.observe(response(200, { 'x-ratelimit-remaining': '100', 'x-ratelimit-reset': '5' }));
  const calls: number[] = [];
  await limiter.request(async () => { calls.push(timer.now()); return response(); });
  await limiter.request(async () => { calls.push(timer.now()); return response(); });
  assert.deepEqual(calls, [0, 11_000]);
});

test('primary responses missing reset headers wait a minute rather than immediately retrying', async () => {
  const timer = clock();
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  const calls: number[] = [];
  await limiter.request(async () => {
    calls.push(timer.now());
    return calls.length === 1 ? response(403, { 'x-ratelimit-remaining': '0' }) : response();
  });
  assert.deepEqual(calls, [0, 60_000]);
});

test('stale primary reset headers still pause a minute before retrying', async () => {
  const timer = clock(100_000);
  const limiter = createGitHubRateLimiter({ ...timer, minimumIntervalMs: 0 });
  const calls: number[] = [];
  await limiter.request(async () => {
    calls.push(timer.now());
    return calls.length === 1 ? response(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '99' }) : response();
  });
  assert.deepEqual(calls, [100_000, 160_000]);
});
