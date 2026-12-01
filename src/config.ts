import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface Prov { id: string; name: string; host: string; port: number; tls: boolean; username?: string; password?: string; maxConnections: number; isBackup?: boolean }
export interface Idx { id: string; name: string; url: string; apiKey: string }
export interface Cfg { key: string; providers: Prov[]; indexers: Idx[]; settings: { maxSizeGB: number; maxResults: number } }

export const dataDir = process.env.DATA_DIR ?? './data';
const file = path.join(dataDir, 'config.json');

function load(): Cfg {
  let c: Partial<Cfg> = {};
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const e = process.env;
  const cfg: Cfg = {
    key: e.KEY || c.key || crypto.randomBytes(12).toString('hex'),
    providers: c.providers ?? [], indexers: c.indexers ?? [],
    settings: { maxSizeGB: 0, maxResults: 20, ...c.settings },
  };
  if (!cfg.providers.length && e.NNTP_HOST) // optional env seed (handy for testing)
    cfg.providers.push({ id: 'env', name: e.NNTP_HOST, host: e.NNTP_HOST, port: Number(e.NNTP_PORT ?? 563), tls: (e.NNTP_TLS ?? '1') === '1',
      username: e.NNTP_USER, password: e.NNTP_PASS, maxConnections: Number(e.NNTP_CONNS ?? 20) });
  return cfg;
}
export const cfg = load();
export function save() {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}
// Persist the generated access key on first boot. Otherwise every restart
// invents a new key and every bookmarked addon/stream URL breaks.
try {
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!onDisk || typeof onDisk.key !== 'string' || !onDisk.key) save();
} catch {
  try { save(); } catch {}
}
/** Config for the UI: secrets replaced by a flag. */
export const publicCfg = () => ({
  providers: cfg.providers.map(({ password, ...p }) => ({ ...p, hasPassword: !!password })),
  indexers: cfg.indexers.map(({ apiKey, ...i }) => ({ ...i, hasKey: !!apiKey })),
  settings: cfg.settings,
});
