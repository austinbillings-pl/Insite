export interface GitHubApiResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface GitHubRateLimitWait {
  message: string;
  waitMs: number;
  remaining?: number;
  resetAt?: number;
}

interface Options {
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  minimumIntervalMs?: number;
  maxRetries?: number;
}

interface Budget {
  remaining?: number;
  resetEpoch?: number;
  resetAt?: number;
  probing?: boolean;
  lastProbeAt?: number;
}

type WaitCallback = (progress: GitHubRateLimitWait) => void;
type WaitReason = 'primary' | 'secondary' | 'spacing';
const MAX_WAIT_CHUNK = 30_000;
const RESET_MARGIN = 1000;

function numberHeader(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function headersOf(response: GitHubApiResponse) {
  return Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]));
}

/** Queue REST requests across imports and respect the quota GitHub reports. */
export function createGitHubRateLimiter(options: Options = {}) {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  const interval = Math.max(0, options.minimumIntervalMs ?? 1000);
  const maxRetries = Math.max(0, options.maxRetries ?? 5);
  const budgets = new Map<string, Budget>();
  const listeners = new Map<symbol, WaitCallback>();
  let queue: Promise<void> = Promise.resolve();
  let nextStart = 0;
  let cooldown = 0;
  let currentWait: { until: number; reason: WaitReason; resource: string } | undefined;

  function resetDeadline(resetEpoch: number, headers: Record<string, string>) {
    const serverDate = Date.parse(headers.date ?? '');
    const reference = Number.isFinite(serverDate) ? serverDate : now();
    return now() + Math.max(0, resetEpoch * 1000 - reference) + RESET_MARGIN;
  }

  function observe(response: GitHubApiResponse) {
    const headers = headersOf(response);
    const resource = headers['x-ratelimit-resource'] ?? 'core';
    const remaining = numberHeader(headers['x-ratelimit-remaining']);
    const resetEpoch = numberHeader(headers['x-ratelimit-reset']);
    if (remaining === undefined && resetEpoch === undefined) return;
    const budget = budgets.get(resource) ?? {};
    const newWindow = resetEpoch !== undefined && (budget.resetEpoch === undefined || resetEpoch > budget.resetEpoch);
    if (remaining !== undefined) {
      // Different GitHub regions can report a larger count in the same window.
      // Retain the lower observed allowance so those fluctuations cannot overspend it.
      budget.remaining = newWindow || budget.remaining === undefined || budget.probing ? remaining : Math.min(budget.remaining, remaining);
      budget.probing = false;
    }
    if (resetEpoch !== undefined && (budget.resetEpoch === undefined || resetEpoch >= budget.resetEpoch)) {
      const deadline = resetDeadline(resetEpoch, headers);
      budget.resetAt = newWindow ? deadline : Math.max(budget.resetAt ?? 0, deadline);
      budget.resetEpoch = resetEpoch;
    }
    budgets.set(resource, budget);
  }

  function progress(wait: { until: number; reason: WaitReason; resource: string }): GitHubRateLimitWait {
    const waitMs = Math.max(0, wait.until - now());
    const seconds = Math.max(1, Math.ceil(waitMs / 1000));
    const duration = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60 ? ` ${seconds % 60}s` : ''}`;
    const budget = budgets.get(wait.resource);
    const message = wait.reason === 'primary'
      ? `GitHub API rate limit: ${budget?.remaining ?? 0} requests remaining; resuming in ${duration}`
      : wait.reason === 'secondary'
        ? `GitHub requested a pause; retrying in ${duration}`
        : 'Waiting to contact GitHub';
    return { message, waitMs, ...(budget?.remaining !== undefined ? { remaining: budget.remaining } : {}), ...(budget?.resetAt !== undefined ? { resetAt: budget.resetAt } : {}) };
  }

  function notify(listener: WaitCallback, value: GitHubRateLimitWait) {
    try { listener({ ...value }); }
    catch { /* A closed subscriber must not interrupt another import. */ }
  }

  async function waitUntil(until: number, reason: WaitReason, resource: string) {
    currentWait = { until, reason, resource };
    try {
      while (now() < until) {
        const value = progress(currentWait);
        for (const listener of [...listeners.values()]) notify(listener, value);
        await sleep(Math.min(MAX_WAIT_CHUNK, until - now()));
      }
    } finally { currentWait = undefined; }
  }

  async function ready(resource: string) {
    const budget = budgets.get(resource);
    if (budget?.remaining === 0) {
      // After a reset, allow exactly one serialized request to discover the new
      // allowance. If GitHub still reports zero, the retry loop waits again.
      const deadline = budget.probing
        ? Math.max(budget.resetAt ?? 0, (budget.lastProbeAt ?? now()) + 60_000)
        : budget.resetAt ?? now() + 60_000;
      if (deadline > now()) await waitUntil(deadline, 'primary', resource);
      budget.remaining = 1;
      budget.probing = true;
      budget.lastProbeAt = now();
    }
    if (cooldown > now()) await waitUntil(cooldown, 'secondary', resource);
    if (nextStart > now()) await waitUntil(nextStart, 'spacing', resource);
  }

  function retryAfter(headers: Record<string, string>): number | undefined {
    const value = headers['retry-after'];
    if (value === undefined) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value) * 1000;
    const date = Date.parse(value);
    if (!Number.isFinite(date)) return undefined;
    const serverDate = Date.parse(headers.date ?? '');
    return Math.max(0, date - (Number.isFinite(serverDate) ? serverDate : now()));
  }

  function request<T extends GitHubApiResponse>(operation: () => Promise<T>, onWait?: WaitCallback, resource = 'core'): Promise<T> {
    const subscription = Symbol();
    if (onWait) {
      listeners.set(subscription, onWait);
      if (currentWait) notify(onWait, progress(currentWait));
      else if (listeners.size > 1) notify(onWait, { message: 'Waiting to contact GitHub', waitMs: 0 });
    }
    const result = queue.then(async () => {
      for (let attempt = 0; ; attempt++) {
        await ready(resource);
        const budget = budgets.get(resource);
        if (budget?.remaining !== undefined) budget.remaining = Math.max(0, budget.remaining - 1);
        nextStart = now() + interval;
        const response = await operation();
        observe(response);
        const headers = headersOf(response);
        const rejected = response.status === 403 || response.status === 429;
        const primary = rejected && numberHeader(headers['x-ratelimit-remaining']) === 0;
        const retry = retryAfter(headers);
        const secondary = rejected && (response.status === 429 || retry !== undefined || /rate[\s_-]*limit|secondary|abuse detection/i.test(response.body));
        if (!primary && !secondary) return response;
        if (primary) {
          const current = budgets.get(headers['x-ratelimit-resource'] ?? resource)!;
          // Missing or stale reset information must not cause an immediate retry.
          const serverDate = Date.parse(headers.date ?? '');
          const resetEpoch = numberHeader(headers['x-ratelimit-reset']);
          if (resetEpoch === undefined || resetEpoch * 1000 <= (Number.isFinite(serverDate) ? serverDate : now())) {
            current.resetAt = Math.max(current.resetAt ?? 0, now() + 60_000);
          }
          if (retry !== undefined) cooldown = Math.max(cooldown, now() + retry);
        } else {
          const delay = (retry ?? 60_000) * 2 ** attempt;
          cooldown = Math.max(cooldown, now() + Math.max(delay, 1000));
        }
        if (attempt >= maxRetries) return response;
      }
    });
    queue = result.then(() => undefined, () => undefined);
    return result.finally(() => { listeners.delete(subscription); });
  }

  return { request, observe };
}

export const githubRateLimiter = createGitHubRateLimiter();
