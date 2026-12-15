import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createGitHubRateLimiter, type GitHubApiResponse as GitHubResponse } from './github-rate-limit';

const exec = promisify(execFile);
type ProgressCallback = (progress: { message: string }) => void;
const progressContext = new AsyncLocalStorage<ProgressCallback | undefined>();

export function githubEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'GH_TOKEN' && !key.startsWith('GH_TOKEN_')));
}

export async function githubGitProtocol(): Promise<'ssh' | 'https'> {
  try {
    const { stdout } = await exec('gh', ['config', 'get', 'git_protocol', '--host', 'github.com'], {
      env: githubEnvironment(), timeout: 5000,
    });
    return stdout.trim() === 'ssh' ? 'ssh' : 'https';
  } catch {
    // A missing or unreadable preference should not prevent a signed-in import.
    return 'https';
  }
}

/** gh --include keeps rate-limit headers available even on HTTP failures. */
export function parseGitHubResponse(output: string): GitHubResponse {
  let remaining = output;
  for (;;) {
    const status = /^HTTP\/[\d.]+\s+(\d{3})[^\r\n]*\r?\n/.exec(remaining);
    const separator = /\r?\n\r?\n/.exec(remaining);
    if (!status || !separator) throw new Error('The GitHub CLI returned a response without HTTP headers. Update gh and try again.');
    const headers: Record<string, string> = {};
    for (const line of remaining.slice(status[0].length, separator.index).split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    const body = remaining.slice(separator.index + separator[0].length);
    if (/^HTTP\/[\d.]+\s+\d{3}/.test(body)) { remaining = body; continue; }
    return { status: Number(status[1]), headers, body };
  }
}

async function runGh(path: string): Promise<GitHubResponse> {
  try {
    // Comparisons also contain large file patches that the Git importer does
    // not need. Keep CLI output to the metadata while preserving error bodies.
    const selection = path.includes('/compare/') ? ['--jq', 'if type == "object" and has("commits") then {total_commits, commits: [.commits[] | {sha}], merge_base_commit: {sha: .merge_base_commit.sha}} else . end'] : [];
    const result = await exec('gh', ['api', path, '--include', '--header', 'Accept: application/vnd.github+json', ...selection], {
      env: githubEnvironment(), maxBuffer: 12_000_000, timeout: 45_000,
    });
    return parseGitHubResponse(result.stdout);
  } catch (error) {
    const failure = error as { code?: string | number; stdout?: string; stderr?: string; killed?: boolean };
    if (failure.code === 'ENOENT') throw new Error('GitHub CLI is not installed. Install gh and run gh auth login, then try again.');
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('The GitHub response exceeds the supported import size. Export a smaller changeset instead.');
    if (failure.stdout?.startsWith('HTTP/')) return parseGitHubResponse(failure.stdout);
    if (failure.killed) throw new Error('The GitHub request timed out. Check your connection and try again.');
    if (/401|authentication|gh auth login|not logged/i.test(failure.stderr ?? '')) throw new Error('GitHub access needs authentication. Run gh auth login in your terminal, then try again.');
    if (error instanceof Error && error.message.startsWith('The GitHub CLI returned')) throw error;
    throw new Error('The GitHub request failed. Check your connection and gh auth status, then try again.');
  }
}

function parseBody<T>(response: GitHubResponse): T {
  if ((response.status === 403 || response.status === 429) && (response.status === 429
    || response.headers['x-ratelimit-remaining'] === '0' || response.headers['retry-after'] !== undefined
    || /rate[\s_-]*limit|abuse detection/i.test(response.body))) {
    throw new Error('GitHub is still limiting requests after waiting and retrying. Try importing the changeset again later.');
  }
  if (response.status === 401) throw new Error('GitHub access needs authentication. Run gh auth login in your terminal, then try again.');
  if (response.status === 404) throw new Error('GitHub could not find this repository, commit, or file. Check the URL and your gh account access.');
  if (response.status === 403) throw new Error('GitHub denied access to this repository. Check that your gh account has permission to read it.');
  if (response.status < 200 || response.status >= 300) throw new Error(`GitHub returned an error (${response.status}). Try importing the changeset again.`);
  try { return JSON.parse(response.body) as T; }
  catch { throw new Error('GitHub returned an unreadable response. Try importing the changeset again.'); }
}

/** A single client shares its budget and request queue across every import. */
export function createGitHubApi({ transport = runGh, limiter = createGitHubRateLimiter() } = {}) {
  let initialized: Promise<void> | undefined;
  const bootstrapListeners = new Map<symbol, ProgressCallback>();
  let bootstrapProgress: { message: string } | undefined;
  async function bootstrap(onProgress?: ProgressCallback) {
    const subscription = Symbol();
    if (onProgress) {
      bootstrapListeners.set(subscription, onProgress);
      if (bootstrapProgress) {
        try { onProgress({ ...bootstrapProgress }); }
        catch { /* A closed progress listener must not interrupt quota tracking. */ }
      }
    }
    if (!initialized) {
      initialized = (async () => {
        const response = await limiter.request(() => transport('rate_limit'), wait => {
          bootstrapProgress = { message: wait.message };
          for (const listener of [...bootstrapListeners.values()]) {
            try { listener({ ...bootstrapProgress }); }
            catch { /* A closed progress listener must not interrupt quota tracking. */ }
          }
        });
        const value = parseBody<{ resources?: { core?: { limit: number; remaining: number; reset: number } } }>(response);
        const core = value.resources?.core;
        const headers = response.headers;
        const headerRemaining = headers['x-ratelimit-remaining'];
        const headerReset = headers['x-ratelimit-reset'];
        const validHeader = headerRemaining !== undefined && /^\d+$/.test(headerRemaining) && Number.isSafeInteger(Number(headerRemaining))
          && headerReset !== undefined && /^\d+$/.test(headerReset) && Number.isSafeInteger(Number(headerReset)) && Number(headerReset) > 0
          && (!headers['x-ratelimit-resource'] || headers['x-ratelimit-resource'] === 'core');
        if (validHeader) limiter.observe(response);
        else if (core && Number.isSafeInteger(core.remaining) && core.remaining >= 0 && Number.isSafeInteger(core.reset) && core.reset > 0) {
          const headerAllowance = headerRemaining !== undefined && /^\d+$/.test(headerRemaining) && Number.isSafeInteger(Number(headerRemaining))
            && (!headers['x-ratelimit-resource'] || headers['x-ratelimit-resource'] === 'core') ? Number(headerRemaining) : undefined;
          const remaining = headerAllowance === undefined ? core.remaining : Math.min(core.remaining, headerAllowance);
          limiter.observe({ ...response, headers: { ...headers, 'x-ratelimit-resource': 'core', 'x-ratelimit-limit': String(core.limit), 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': String(core.reset) } });
        } else throw new Error('GitHub did not return its API quota. Try importing the changeset again.');
      })().catch(error => { initialized = undefined; throw error; }).finally(() => { bootstrapProgress = undefined; });
    }
    try { await initialized; }
    finally { bootstrapListeners.delete(subscription); }
  }

  return {
    async json<T>(path: string, onProgress?: ProgressCallback): Promise<T> {
      await bootstrap(onProgress);
      const response = await limiter.request(() => transport(path), wait => onProgress?.({ message: wait.message }));
      return parseBody<T>(response);
    },
  };
}

const githubApi = createGitHubApi();

export function withGitHubProgress<T>(onProgress: ProgressCallback | undefined, operation: () => Promise<T>): Promise<T> {
  return progressContext.run(onProgress, operation);
}

export function githubJson<T>(path: string): Promise<T> {
  return githubApi.json<T>(path, progressContext.getStore());
}
