import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createLogger } from './logging/logger.js';
import { FileStream } from './usenet/pool/file-stream.js';
import { MultiProviderPool } from './usenet/pool/multi-provider-pool.js';
import { DEFAULT_ENGINE_OPTIONS } from './usenet/types.js';
import type { Nzb, NzbFile } from './usenet/nzb/model.js';

const logger = createLogger('archive');
const VIDEO_RE = /\.(mkv|mp4|m4v|avi|ts|webm|mov|m2ts)$/i;
const ARCHIVE_RE = /\.(rar|r\d{2,3}|7z(\.\d+)?|zip|s\d{2,3}|t\d{2,3}|vol\d+\+\d+\.par2)$/i;
const ARCHIVE_PART_RE = /\.(rar|r\d{2,3}|7z(\.\d+)?|zip|s\d{2,3}|t\d{2,3})$/i;

export interface ExtractedVideo {
  path: string;
  filename: string;
  size: number;
  cleanup: () => Promise<void>;
}

function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; if (out.length > 2_000_000) out = out.slice(-2_000_000); });
    p.stderr.on('data', (d) => { err += d; if (err.length > 2_000_000) err = err.slice(-2_000_000); });
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${cmd} timed out`)); }, opts.timeoutMs ?? 15 * 60_000);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? 1, out, err }); });
  });
}

function archiveFiles(nzb: Nzb): NzbFile[] {
  return nzb.files.filter((f) => {
    const name = f.filename ?? f.subject;
    return ARCHIVE_PART_RE.test(name);
  }).sort((a, b) => (a.filename ?? a.subject).localeCompare(b.filename ?? b.subject, undefined, { numeric: true }));
}

function partName(f: NzbFile, i: number): string {
  const name = (f.filename ?? f.subject).replace(/[\\/]+/g, '_');
  // ensure 7z can detect volumes by keeping extension-ish suffix; if obfuscated, synthesize
  if (ARCHIVE_PART_RE.test(name)) return name;
  return `part-${String(i).padStart(3, '0')}.bin`;
}

async function writeStreamToFile(stream: FileStream, outPath: string): Promise<void> {
  await stream.open();
  const fd = fs.openSync(outPath, 'w');
  try {
    const size = stream.size();
    const chunk = 4 * 1024 * 1024;
    let off = 0;
    while (off < size) {
      const n = Math.min(chunk, size - off);
      const buf = await stream.readAt(off, n);
      if (!buf.length) break;
      fs.writeSync(fd, buf);
      off += buf.length;
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function materializeParts(nzb: Nzb, pool: MultiProviderPool, dir: string): Promise<string[]> {
  const files = archiveFiles(nzb);
  if (!files.length) throw new Error('No archive parts found in NZB');
  // Prefer the "first" rar/7z volume for extraction command; materialize all parts.
  const paths: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const out = path.join(dir, partName(f, i));
    const s = new FileStream(pool, { segments: f.segments, filename: f.filename }, nzb.hash, DEFAULT_ENGINE_OPTIONS);
    logger.info({ nzbHash: nzb.hash, file: f.filename ?? f.subject, out }, 'materializing archive part');
    await writeStreamToFile(s, out);
    paths.push(out);
  }
  return paths;
}

function pickEntry(listOut: string): string | undefined {
  // Parse 7z -slt output: blocks separated by blank lines, Path = ..., Size = ...
  const blocks = listOut.split(/\n\n+/);
  let best: { path: string; size: number } | undefined;
  for (const b of blocks) {
    const p = /\nPath = (.+)/.exec('\n' + b)?.[1]?.trim();
    const s = Number(/\nSize = (\d+)/.exec('\n' + b)?.[1]);
    const attr = /\nAttributes = (.+)/.exec('\n' + b)?.[1] ?? '';
    if (!p || !Number.isFinite(s) || attr.includes('D')) continue;
    if (!VIDEO_RE.test(p)) continue;
    if (!best || s > best.size) best = { path: p, size: s };
  }
  return best?.path;
}

function findFirstVolume(paths: string[]): string {
  const by = (re: RegExp) => paths.find((p) => re.test(path.basename(p).toLowerCase()));
  return by(/\.part0*1\.rar$/) || by(/\.rar$/) || by(/\.7z\.001$/) || by(/\.7z$/) || by(/\.zip$/) || paths[0];
}

export async function extractMainVideo(nzb: Nzb, pool: MultiProviderPool, cacheDir: string): Promise<ExtractedVideo> {
  const dest = path.join(cacheDir, 'extracted', nzb.hash);
  const marker = path.join(dest, '.complete.json');
  if (fs.existsSync(marker)) {
    try {
      const m = JSON.parse(fs.readFileSync(marker, 'utf8'));
      if (m?.path && fs.existsSync(m.path)) return { ...m, cleanup: async () => {} };
    } catch {}
  }
  fs.mkdirSync(dest, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usenet-arc-'));
  const cleanupTmp = async () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} };
  try {
    const parts = await materializeParts(nzb, pool, tmp);
    const first = findFirstVolume(parts);
    const list = await run('7zz', ['l', '-slt', '-ba', first], { timeoutMs: 5 * 60_000 });
    const text = list.out + '\n' + list.err;
    const entry = pickEntry(text);
    if (!entry) throw new Error('No playable video found inside archive');
    logger.info({ nzbHash: nzb.hash, entry }, 'extracting archive video');
    const extDir = path.join(dest, 'out');
    fs.mkdirSync(extDir, { recursive: true });
    const ex = await run('7zz', ['x', '-y', `-o${extDir}`, first, entry], { timeoutMs: 30 * 60_000 });
    if (ex.code !== 0) throw new Error(`7zz extract failed: ${(ex.err || ex.out).slice(-500)}`);
    const outPath = path.join(extDir, entry);
    if (!fs.existsSync(outPath)) {
      // sometimes 7z extracts with basename only depending; search
      const base = path.basename(entry);
      const found = walk(extDir).find((p) => path.basename(p) === base);
      if (!found) throw new Error('Extracted file not found');
      fs.writeFileSync(marker, JSON.stringify({ path: found, filename: base, size: fs.statSync(found).size }));
      return { path: found, filename: base, size: fs.statSync(found).size, cleanup: cleanupTmp };
    }
    const size = fs.statSync(outPath).size;
    fs.writeFileSync(marker, JSON.stringify({ path: outPath, filename: path.basename(entry), size }));
    return { path: outPath, filename: path.basename(entry), size, cleanup: cleanupTmp };
  } catch (e) {
    await cleanupTmp();
    throw e;
  }
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

export function isArchiveNzb(nzb: Nzb): boolean {
  const hasVideo = nzb.files.some((f) => f.filename && VIDEO_RE.test(f.filename));
  if (hasVideo) return false;
  return nzb.files.some((f) => ARCHIVE_PART_RE.test(f.filename ?? f.subject));
}
