import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const label = 'com.insite.server';
const root = fileURLToPath(new URL('../', import.meta.url));
const agents = path.join(os.homedir(), 'Library/LaunchAgents');
const logs = path.join(os.homedir(), 'Library/Logs/Insite');
const plist = path.join(agents, `${label}.plist`);
const log = path.join(logs, 'server.log');
const url = 'http://localhost:5173';

function run(program, args, optional = false) {
  const result = spawnSync(program, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0 && !optional) throw new Error(result.stderr.trim() || `${program} exited ${result.status}`);
  return result;
}

function checkPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', error => reject(error.code === 'EADDRINUSE'
      ? new Error('Port 5173 is already in use. Stop the manually started Insite server, then retry.')
      : error));
    probe.listen(5173, '127.0.0.1', () => probe.close(resolve));
  });
}

async function waitForServer(target) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const [page, library] = await Promise.all([
        fetch(`${url}/`, { signal: AbortSignal.timeout(1000) }),
        fetch(`${url}/api/changesets`, { signal: AbortSignal.timeout(1000) }),
      ]);
      const status = run('/bin/launchctl', ['print', target], true);
      if (page.ok && library.ok && /<title>\s*Insite\s*<\/title>/i.test(await page.text())
        && Array.isArray(await library.json()) && status.status === 0 && /state = running/.test(status.stdout)) return;
    } catch {
      // The server may still be starting or waiting for launchd's restart delay.
    }
    await setTimeout(250);
  }
  throw new Error(`Insite did not become ready. Check ${log}`);
}

try {
  if (process.platform !== 'darwin') throw new Error('The background service setup requires macOS.');
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${label}`;
  const loaded = () => run('/bin/launchctl', ['print', target], true).status === 0;

  switch (process.argv[2]) {
    case 'install': {
      try { await access(path.join(root, 'dist/index.html')); }
      catch { throw new Error('Build Insite with npm run build before installing the service.'); }
      if (!loaded()) await checkPort();
      const wrapper = path.join(root, 'scripts/insite-server.sh');
      await chmod(wrapper, 0o755);
      await mkdir(agents, { recursive: true });
      await mkdir(logs, { recursive: true });
      const agent = {
        Label: label,
        ProgramArguments: [wrapper],
        WorkingDirectory: root,
        EnvironmentVariables: { PORT: '5173', NODE_ENV: 'production' },
        RunAtLoad: true,
        KeepAlive: true,
        ThrottleInterval: 10,
        StandardOutPath: log,
        StandardErrorPath: log,
      };
      const temporary = path.join(agents, `.${label}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(agent), { flag: 'wx', mode: 0o600 });
        run('/usr/bin/plutil', ['-convert', 'xml1', temporary]);
        run('/usr/bin/plutil', ['-lint', temporary]);
        await rename(temporary, plist);
      } finally { await rm(temporary, { force: true }); }
      if (loaded()) run('/bin/launchctl', ['bootout', target]);
      run('/bin/launchctl', ['enable', target]);
      run('/bin/launchctl', ['bootstrap', domain, plist]);
      await waitForServer(target);
      console.log(`Insite is running at ${url} and will start at login.\nInstalled: ${plist}\nLogs: ${log}`);
      break;
    }
    case 'restart':
      run('/bin/launchctl', ['kickstart', '-k', target]);
      await waitForServer(target);
      console.log(`Insite restarted at ${url}`);
      break;
    case 'status': {
      const status = run('/bin/launchctl', ['print', target], true);
      if (status.status !== 0) {
        console.log('Insite service is not loaded. Run npm run service:install to install it.');
        process.exitCode = 1;
        break;
      }
      const state = /^\s*state = (.+)$/m.exec(status.stdout)?.[1] ?? 'unknown';
      const pid = /^\s*pid = (\d+)$/m.exec(status.stdout)?.[1];
      console.log(`${label}: ${state}${pid ? ` (PID ${pid})` : ''}\nURL: ${url}\nLogs: ${log}`);
      break;
    }
    case 'uninstall':
      if (loaded()) run('/bin/launchctl', ['bootout', target]);
      await rm(plist, { force: true });
      console.log('Insite background service removed. Changesets and logs are preserved.');
      break;
    default:
      throw new Error('Usage: node scripts/service.mjs install|status|restart|uninstall');
  }
} catch (error) {
  console.error(`Insite: ${error.message}`);
  process.exitCode = 1;
}
