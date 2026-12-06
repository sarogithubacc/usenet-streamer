// Graceful no-provider dashboard contract: /api/stats must stay 200 with zeroed
// live data instead of throwing, so a fresh install can still open the UI.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 8791;
const key = 'nokey';
const dataDir = fs.mkdtempSync('/tmp/ms-noprov-');
const env = { ...process.env, PORT: String(port), KEY: key, DATA_DIR: dataDir, CACHE_GB: '0' };
delete env.NNTP_HOST;
delete env.NNTP_PORT;
delete env.NNTP_TLS;
delete env.NNTP_USER;
delete env.NNTP_PASS;
delete env.NNTP_CONNS;

const child = spawn(process.execPath, [path.join(root, 'dist/server.js')], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (b) => {
  stderr += String(b);
});

const base = `http://127.0.0.1:${port}`;
const waitFor = async () => {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/${key}/api/stats?key=${key}`);
      if (r.status === 200) return r;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start\n${stderr}`);
};

let fails = 0;
const check = (name, ok) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (!ok) fails++;
};

try {
  const res = await waitFor();
  const s = await res.json();
  check('no-provider stats is 200', res.status === 200);
  check('no-provider flag is false', s.providersConfigured === false);
  check('no-provider zero tiles', s.tiles.activeStreams === 0 && s.tiles.currentBytesPerSec === 0);
  check('no-provider empty lists', s.providers.length === 0 && s.streams.length === 0);
  check('no-provider zero pool', s.pool.providerCount === 0 && s.pool.globalDownloadMax === 0);
  check('no-provider zero bandwidth', s.bandwidth.today.downloaded === 0 && s.bandwidth.month.downloaded === 0);
  check('no-provider system/version still live', s.system.cpu.cores > 0 && !!s.version.node);
  check('no-provider recent logs array', Array.isArray(s.recentLogs));
  const activity = await (await fetch(`${base}/api/activity?range=24h&key=${key}`)).json();
  check('no-provider activity is empty', Array.isArray(activity.entries) && activity.entries.length === 0 && activity.counts['10d'] === 0);
  const hiddenEmpty = await (
    await fetch(`${base}/api/activity/hide?key=${key}`, { method: 'POST' })
  ).json();
  check('no-provider hide works', hiddenEmpty.hidden === true);
  const restoredEmpty = await (
    await fetch(`${base}/api/activity/unhide?key=${key}`, { method: 'POST' })
  ).json();
  check('no-provider unhide works', restoredEmpty.hidden === false);
  const page = await fetch(`${base}/${key}`);
  check('no-provider UI shell still served', page.status === 200);
} catch (err) {
  console.error('FAIL', err instanceof Error ? err.message : String(err));
  fails++;
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
