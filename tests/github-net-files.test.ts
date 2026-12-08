import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { loadGitHubChangeset } from '../server/github';

const fork = 'b'.repeat(40);
const first = 'c'.repeat(40);
const head = 'd'.repeat(40);
const repo = 'example/project';
const envelope = (text: string) => ({ type: 'file', size: Buffer.byteLength(text), encoding: 'base64', content: Buffer.from(text).toString('base64') });
const commit = (sha: string, parent: string, message: string) => ({
  sha, commit: { message, author: { name: 'Author', date: '2026-11-18T12:00:00Z' } }, author: null,
  parents: [{ sha: parent }], files: [{ filename: 'a.ts', status: 'modified', sha }],
});

async function withGitHub(responses: Record<string, unknown>, run: () => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'insite-net-files-'));
  const previous = { PATH: process.env.PATH, INSITE_NET_FIXTURE: process.env.INSITE_NET_FIXTURE };
  try {
    const fixture = join(directory, 'responses.json');
    await writeFile(fixture, JSON.stringify(responses));
    await writeFile(join(directory, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const endpoint = process.argv[3];
const fixture = JSON.parse(fs.readFileSync(process.env.INSITE_NET_FIXTURE, 'utf8'));
const quota = { limit: 5000, remaining: 4900, reset: Math.floor(Date.now() / 1000) + 3600, used: 100, resource: 'core' };
if (endpoint !== 'rate_limit' && !(endpoint in fixture)) { console.error('Unexpected endpoint: ' + endpoint); process.exit(1); }
let response = endpoint === 'rate_limit' ? { resources: { core: quota }, rate: quota } : fixture[endpoint];
if (Array.isArray(response?.__responses)) {
  const responses = response.__responses;
  response = responses.length > 1 ? responses.shift() : responses[0];
  fs.writeFileSync(process.env.INSITE_NET_FIXTURE, JSON.stringify(fixture));
}
if (process.argv.includes('--include')) process.stdout.write('HTTP/2.0 200 OK\\r\\nX-Ratelimit-Limit: 5000\\r\\nX-Ratelimit-Remaining: 4900\\r\\nX-Ratelimit-Reset: ' + (Math.floor(Date.now() / 1000) + 3600) + '\\r\\nX-Ratelimit-Resource: core\\r\\n\\r\\n');
process.stdout.write(JSON.stringify(response));
`, { mode: 0o755 });
    process.env.PATH = `${directory}${delimiter}${previous.PATH ?? ''}`;
    process.env.INSITE_NET_FIXTURE = fixture;
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

function history() {
  return {
    [`repos/${repo}/commits/${first}?per_page=100&page=1`]: commit(first, fork, 'First'),
    [`repos/${repo}/commits/${head}?per_page=100&page=1`]: commit(head, first, 'Second'),
    [`repos/${repo}/contents/a.ts?ref=${fork}`]: envelope('return 0;\n'),
    [`repos/${repo}/contents/a.ts?ref=${first}`]: envelope('return 1;\n'),
    [`repos/${repo}/contents/a.ts?ref=${head}`]: envelope('return 2;\n'),
  };
}

test('a single GitHub commit exposes the same files as its net state', async () => {
  await withGitHub(history(), async () => {
    const changeset = await loadGitHubChangeset(`https://github.com/${repo}/commit/${head}`);
    assert.deepEqual(changeset.netFiles, changeset.commits[0].files);
  });
});

