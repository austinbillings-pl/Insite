import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fetchPullRequestCommitShas } from '../server/github';

const repo = 'example/project';
const baseSha = 'a'.repeat(40);
const mergeCommitSha = 'b'.repeat(40);
const beforeMerge = 'c'.repeat(40);
const shas = Array.from({ length: 408 }, (_, index) => (index + 1).toString(16).padStart(40, '0'));
const expected = { baseSha, headSha: shas.at(-1)!, commits: shas.length };

interface Comparison {
  total_commits: number;
  ahead_by: number;
  commits: { sha: string }[];
  merge_base_commit: { sha: string };
}

function comparisonPath(base: string, page: number): string {
  return `repos/${repo}/compare/${base}...${expected.headSha}?per_page=100&page=${page}`;
}

function historyPages(base = baseSha): Record<string, Comparison> {
  const result: Record<string, Comparison> = {};
  for (let offset = 0; offset < shas.length; offset += 100) {
    result[comparisonPath(base, offset / 100 + 1)] = {
      total_commits: shas.length,
      ahead_by: shas.length,
      commits: shas.slice(offset, offset + 100).map(sha => ({ sha })),
      merge_base_commit: { sha: base },
    };
  }
  return result;
}

async function withGitHub(responses: Record<string, unknown>, run: (calls: () => Promise<string[]>, allCalls: () => Promise<string[]>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'insite-github-history-'));
  const fixture = join(directory, 'responses.json');
  const callsPath = join(directory, 'calls.jsonl');
  const keys = ['PATH', 'GH_TOKEN', 'GH_TOKEN_INSITE_TEST', 'INSITE_GH_FIXTURE', 'INSITE_GH_CALLS'] as const;
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    await writeFile(fixture, JSON.stringify(responses));
    await writeFile(callsPath, '');
    await writeFile(join(directory, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
if (Object.keys(process.env).some(key => key === 'GH_TOKEN' || key.startsWith('GH_TOKEN_'))) {
  console.error('Unexpected inherited GitHub authentication variable');
  process.exit(1);
}
const args = process.argv.slice(2);
if (args[0] !== 'api' || args[1] !== 'rate_limit' && !args[1].startsWith('repos/')) {
  console.error('Expected the GitHub REST API');
  process.exit(1);
}
const endpoint = args[1];
fs.appendFileSync(process.env.INSITE_GH_CALLS, JSON.stringify(endpoint) + '\\n');
if (fs.readFileSync(process.env.INSITE_GH_CALLS, 'utf8').trim().split('\\n').length > 14) {
  console.error('Pagination exceeded fixture watchdog');
  process.exit(1);
}
const responses = JSON.parse(fs.readFileSync(process.env.INSITE_GH_FIXTURE, 'utf8'));
if (endpoint !== 'rate_limit' && !(endpoint in responses)) {
  console.error('Unexpected API endpoint');
  process.exit(1);
}
const reset = Math.floor(Date.now() / 1000) + 3600;
const core = { limit: 5000, remaining: 4900, reset };
const response = endpoint === 'rate_limit' ? { resources: { core } } : responses[endpoint];
process.stdout.write('HTTP/2.0 200 OK\\r\\nDate: ' + new Date().toUTCString() + '\\r\\nX-Ratelimit-Limit: 5000\\r\\nX-Ratelimit-Remaining: 4900\\r\\nX-Ratelimit-Reset: ' + reset + '\\r\\nX-Ratelimit-Resource: core\\r\\n\\r\\n' + JSON.stringify(response));
`, { mode: 0o755 });
    process.env.PATH = `${directory}${delimiter}${previous.PATH ?? ''}`;
    process.env.GH_TOKEN = 'ignored-test-token';
    process.env.GH_TOKEN_INSITE_TEST = 'ignored-test-token';
    process.env.INSITE_GH_FIXTURE = fixture;
    process.env.INSITE_GH_CALLS = callsPath;
    const allCalls = async () => (await readFile(callsPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string);
    await run(async () => (await allCalls()).filter(endpoint => endpoint !== 'rate_limit'), allCalls);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(directory, { recursive: true, force: true });
  }
}

test('loads all 408 PR commits from paginated comparisons without inherited token variables', { timeout: 15000 }, async () => {
  await withGitHub(historyPages(), async (calls, allCalls) => {
    assert.deepEqual(await fetchPullRequestCommitShas(repo, '42', expected), shas);
    assert.deepEqual(await calls(), Array.from({ length: 5 }, (_, index) => comparisonPath(baseSha, index + 1)));
    assert.equal((await allCalls())[0], 'rate_limit');
    assert.equal((await allCalls()).filter(endpoint => endpoint === 'rate_limit').length, 1);
  });
});

test('rejects duplicate commit SHAs instead of returning a truncated or repeated history', { timeout: 15000 }, async () => {
  const responses = historyPages();
  responses[comparisonPath(baseSha, 2)].commits[0].sha = shas[0];
  await withGitHub(responses, async calls => {
    await assert.rejects(fetchPullRequestCommitShas(repo, '42', expected));
    assert.ok((await calls()).length <= 5);
  });
});

test('rejects changing totals and incomplete comparison pages', { timeout: 15000 }, async () => {
  for (const failure of ['changed-total', 'incomplete'] as const) {
    const responses = historyPages();
    if (failure === 'changed-total') responses[comparisonPath(baseSha, 2)].total_commits = 409;
    else responses[comparisonPath(baseSha, 5)].commits = [];
    await withGitHub(responses, async calls => {
      await assert.rejects(fetchPullRequestCommitShas(repo, '42', expected));
      assert.ok((await calls()).length <= 5, 'inconsistent history is bounded by the expected page count');
    });
  }
});

test('rejects a full-sized comparison that does not include the pinned PR head', { timeout: 15000 }, async () => {
  const responses = historyPages();
  responses[comparisonPath(baseSha, 5)].commits.at(-1)!.sha = 'e'.repeat(40);
  await withGitHub(responses, async () => {
    await assert.rejects(fetchPullRequestCommitShas(repo, '42', expected));
  });
});

test('uses the pre-merge parent when the current comparison no longer contains the PR history', { timeout: 15000 }, async () => {
  const responses: Record<string, unknown> = {
    ...historyPages(beforeMerge),
    [comparisonPath(baseSha, 1)]: { total_commits: 0, ahead_by: 0, commits: [], merge_base_commit: { sha: expected.headSha } },
    [`repos/${repo}/commits/${mergeCommitSha}`]: { parents: [{ sha: beforeMerge }, { sha: expected.headSha }] },
  };
  await withGitHub(responses, async calls => {
    assert.deepEqual(await fetchPullRequestCommitShas(repo, '42', { ...expected, mergeCommitSha }), shas);
    assert.deepEqual(await calls(), [comparisonPath(baseSha, 1), `repos/${repo}/commits/${mergeCommitSha}`, ...Array.from({ length: 5 }, (_, index) => comparisonPath(beforeMerge, index + 1))]);
  });
});
