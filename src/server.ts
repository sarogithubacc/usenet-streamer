import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { URL } from 'node:url';
import { cfg, save, publicCfg, dataDir, type Prov, type Idx } from './config.js';
import { searchAllDetailed, findStreams, testIndexer, resOf } from './indexers.js';
import { createLogger } from './logging/logger.js';
import { DEFAULT_ENGINE_OPTIONS, type ProviderConfig } from './usenet/types.js';
import { MultiProviderPool } from './usenet/pool/multi-provider-pool.js';
import { SegmentCache } from './usenet/pool/segment-cache.js';
import { StatsAccumulator } from './usenet/stats/accumulator.js';
import { FileStream } from './usenet/pool/file-stream.js';
import { parseNzb } from './usenet/nzb/parse.js';
import { HoleAccumulator, classifyHoles, type HoleHooks } from './usenet/holes.js';
import { openArchiveNzbVideo, isArchiveNzb, pickVideoFile } from './usenet/pool/archive-adapter.js';
import type { SeekableStream } from './usenet/pool/file-stream.js';
import type { Nzb, NzbFile } from './usenet/nzb/model.js';

const logger = createLogger('server');
const env = process.env;

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
const cacheGb = num(env.CACHE_GB, 2);
const prefetch = Math.min(512, Math.max(1, Math.floor(num(env.PREFETCH, 32))));
const cacheDir = env.CACHE_DIR ?? path.join(dataDir, 'cache');
const cache = new SegmentCache({ arenaBytes: 64 * 1024 * 1024, diskBytes: cacheGb * 1024 ** 3,
  diskPath: cacheGb > 0 ? cacheDir : undefined, namespace: 'segments' });
let pool: MultiProviderPool | undefined;
let options = DEFAULT_ENGINE_OPTIONS;

function getPool(): MultiProviderPool {
  if (pool) return pool;
  if (!cfg.providers.length) throw new Error('Add a Usenet provider in Setup first.');
  const providers: ProviderConfig[] = cfg.providers.map((p, i) => ({ ...p, priority: i, pipelineDepth: 1 }));
  options = { ...DEFAULT_ENGINE_OPTIONS,
    maxConcurrentDownloads: providers.reduce((n, p) => n + p.maxConnections, 0),
    prefetchSegments: prefetch, segmentDiskCacheBytes: cacheGb * 1024 ** 3,
    segmentDiskCachePath: cacheGb > 0 ? cacheDir : undefined };
  return (pool = new MultiProviderPool(providers, options, cache, new StatsAccumulator()));
}
function resetPool() { pool?.close(); pool = undefined; sessions.clear(); }

const VIDEO_RE = /\.(mkv|mp4|m4v|avi|ts|webm)$/i;
const MIME: Record<string, string> = {
  mkv: 'video/x-matroska', mp4: 'video/mp4', m4v: 'video/mp4',
  avi: 'video/x-msvideo', ts: 'video/mp2t', webm: 'video/webm',
};

interface Session { nzb: Nzb; file: NzbFile; stream: SeekableStream; filename: string; size: number; last: number }
const sessions = new Map<string, Session>();

class HttpError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

// Indexers (notably nzb.life) rate-limit NZB downloads hard, and players often
// request the same play URL several times (probe, restart, seek). Keep a small
// memory cache plus a disk cache so replaying a release never re-hits the API.
const NZB_CACHE_TTL_MS = 7 * 24 * 60 * 60_000;
const nzbMemory = new Map<string, Buffer>();
const nzbInFlight = new Map<string, Promise<Buffer>>();
const nzbCachePath = (nzbUrl: string) =>
  path.join(cacheDir, 'nzb', crypto.createHash('sha256').update(nzbUrl).digest('hex') + '.nzb');

function rememberNzb(nzbUrl: string, buf: Buffer) {
  nzbMemory.delete(nzbUrl);
  nzbMemory.set(nzbUrl, buf);
  while (nzbMemory.size > 32) nzbMemory.delete(nzbMemory.keys().next().value!);
}

async function cachedNzb(nzbUrl: string, allowStale: boolean): Promise<Buffer | undefined> {
  const mem = nzbMemory.get(nzbUrl);
  if (mem) return mem;
  const p = nzbCachePath(nzbUrl);
  try {
    const st = await fs.promises.stat(p);
    if (!allowStale && Date.now() - st.mtimeMs > NZB_CACHE_TTL_MS) return undefined;
    const buf = await fs.promises.readFile(p);
    rememberNzb(nzbUrl, buf);
    return buf;
  } catch {
    return undefined;
  }
}

function fetchNzb(nzbUrl: string): Promise<Buffer> {
  const running = nzbInFlight.get(nzbUrl);
  if (running) return running;
  const p = (async () => {
    const cached = await cachedNzb(nzbUrl, false);
    if (cached) return cached;
    let lastStatus = 0;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(nzbUrl, {
          signal: AbortSignal.timeout(30_000),
          headers: { 'User-Agent': 'usenet-streamer/0.1', 'Accept': 'application/x-nzb, application/xml, text/xml, */*' },
        });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          rememberNzb(nzbUrl, buf);
          void fs.promises.mkdir(path.dirname(nzbCachePath(nzbUrl)), { recursive: true })
            .then(() => fs.promises.writeFile(nzbCachePath(nzbUrl), buf))
            .catch(() => {});
          return buf;
        }
        lastStatus = res.status;
        if ((res.status === 429 || res.status >= 500) && attempt < 3) {
          const retryAfter = Number(res.headers.get('retry-after'));
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter, 10) * 1000
            : 1000 * 2 ** attempt;
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
    // A stale copy is still far better than failing playback during a rate-limit.
    const stale = await cachedNzb(nzbUrl, true);
    if (stale) {
      logger.warn({ url: nzbUrl, lastStatus, err: lastErr }, 'NZB fetch failed; using cached copy');
      return stale;
    }
    if (lastStatus && !lastErr) {
      throw new HttpError(`NZB fetch failed: ${lastStatus} (indexer rate limit, try again shortly)`, lastStatus === 429 ? 503 : 502);
    }
    throw new HttpError(`NZB fetch failed: ${(lastErr as Error)?.message ?? 'network error'}`, 503);
  })();
  nzbInFlight.set(nzbUrl, p);
  return p.finally(() => nzbInFlight.delete(nzbUrl));
}

const pendingExtractions = new Map<string, Promise<Session>>();

async function addNzb(nzbUrl: string): Promise<Session> {
  if (!/^https?:\/\//i.test(nzbUrl)) throw new HttpError('NZB link must start with http:// or https://', 400);
  const nzb = await parseNzb(await fetchNzb(nzbUrl));
  const existing = sessions.get(nzb.hash);
  if (existing) { existing.last = Date.now(); return existing; }
  const pending = pendingExtractions.get(nzb.hash);
  if (pending) return pending;

  const file = pickVideoFile(nzb);
  if (!file) {
    if (isArchiveNzb(nzb)) {
      const p = (async () => {
        const opened = await openArchiveNzbVideo(nzb, getPool(), options);
        const f = nzb.files[0];
        const s: Session = { nzb, file: f, stream: opened.stream, filename: opened.filename, size: opened.stream.size(), last: Date.now() };
        sessions.set(nzb.hash, s);
        logger.info({ hash: nzb.hash, file: s.filename, size: s.size }, 'archive session opened');
        return s;
      })();
      pendingExtractions.set(nzb.hash, p);
      try { return await p; } finally { pendingExtractions.delete(nzb.hash); }
    }
    const names = nzb.files.map((f) => f.filename ?? f.subject).slice(0, 5).join(', ');
    throw new HttpError(`No plain video file in NZB (RAR/obfuscated not supported yet). Files: ${names}`, 422);
  }
  // Survive isolated dead articles: zero-fill small confirmed holes instead of
  // killing the whole stream, but fail once damage exceeds the policy caps.
  const fileIndex = nzb.files.indexOf(file);
  const holeMap = new HoleAccumulator();
  let targetSize = 0;
  const holes: HoleHooks = {
    onHole: (info) => {
      if (info.segmentIndex !== undefined) holeMap.add(info.nzbFileIndex, info.segmentIndex);
      const verdict = classifyHoles(
        holeMap.runsForFiles(new Set([info.nzbFileIndex])),
        targetSize || undefined,
        1
      );
      return verdict === 'failed' ? 'fail' : 'pad';
    },
    knownHoles: (i) => holeMap.indicesForFile(i),
  };
  const stream = new FileStream(
    getPool(),
    { segments: file.segments, filename: file.filename },
    nzb.hash,
    options,
    undefined,
    { hooks: holes, fileIndex }
  );
  await stream.open();
  targetSize = stream.size();
  const s: Session = { nzb, file, stream, filename: file.filename!, size: stream.size(), last: Date.now() };
  sessions.set(nzb.hash, s);
  logger.info({ hash: nzb.hash, file: s.filename, size: s.size }, 'session opened');
  return s;
}

function serve(req: http.IncomingMessage, res: http.ServerResponse, s: Session) {
  const size = s.size;
  const ext = s.filename.split('.').pop()!.toLowerCase();
  let start = 0, end = size; // half-open
  let status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (m) {
    if (m[1] === '' && m[2] !== '') { start = Math.max(0, size - Number(m[2])); }
    else { start = Number(m[1]); if (m[2] !== '') end = Math.min(size, Number(m[2]) + 1); }
    if (start >= size || start >= end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    status = 206;
  }
  const headers: Record<string, string | number> = {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start,
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end - 1}/${size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();

  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const rs = s.stream.createReadStream({ start, end }, ac.signal);
  rs.on('error', (err) => { logger.warn({ err }, 'read stream error'); res.destroy(); });
  rs.pipe(res);
  s.last = Date.now();
}

const KEY = cfg.key;
const PUB = path.resolve(env.PUBLIC_DIR ?? 'public');
const json = (res: http.ServerResponse, code: number, body: unknown) =>
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
const info = (s: Session) => ({ hash: s.nzb.hash, filename: s.filename, size: s.size,
  url: `/stream/${s.nzb.hash}/${encodeURIComponent(s.filename)}` });
const readJson = (req: http.IncomingMessage) => new Promise<any>((ok, no) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { no(e); } });
});
const rid = () => crypto.randomBytes(6).toString('hex');

/** Open one NNTP connection and authenticate, to verify host, port, TLS and login. */
function testProvider(p: Prov): Promise<string> {
  return new Promise((ok, no) => {
    const sock = p.tls ? tls.connect({ host: p.host, port: p.port, servername: p.host }) : net.connect(p.port, p.host);
    const t = setTimeout(() => { sock.destroy(); no(new Error('Timed out connecting')); }, 12_000);
    let settled = false;
    const done = (e?: Error, m = 'Connected and signed in') => {
      if (settled) return; settled = true; clearTimeout(t); sock.destroy(); e ? no(e) : ok(m);
    };
    let step = 0, buf = '';
    sock.on('error', (e) => done(e));
    sock.on('data', (d) => {
      buf += d;
      // Handle whole response lines; never assume one TCP chunk == one line.
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!line) continue;
        const code = Number(line.slice(0, 3));
        if (step === 0) {
          if (code !== 200 && code !== 201) return done(new Error('Unexpected greeting ' + code));
          if (!p.username) return done(undefined, 'Connected (no login set)');
          sock.write(`AUTHINFO USER ${p.username}\r\n`); step = 1;
        } else if (step === 1) {
          if (code === 281) return done();
          if (code !== 381) return done(new Error('Login rejected (' + code + ')'));
          sock.write(`AUTHINFO PASS ${p.password ?? ''}\r\n`); step = 2;
        } else return done(code === 281 ? undefined : new Error('Wrong username or password (' + code + ')'));
      }
    });
  });
}

const origin = (req: http.IncomingMessage) =>
  env.BASE_URL ?? `${req.headers['x-forwarded-proto'] ?? 'http'}://${req.headers['x-forwarded-host'] ?? req.headers.host}`;
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };

const server = http.createServer(async (req, res) => {
  try {
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();
    const url = new URL(req.url ?? '/', 'http://x');
    let p = url.pathname;
    const prefixed = p.startsWith(`/${KEY}/`);
    if (prefixed) p = p.slice(KEY.length + 1); // Stremio style: /<key>/manifest.json
    if (p === '/' || p === '/index.html')
      return void res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        .end(fs.readFileSync(path.join(PUB, 'index.html')));
    if (!prefixed && url.searchParams.get('key') !== KEY) return void json(res, 401, { error: 'Access key required' });

    // ---- Stremio addon ----
    if (p === '/manifest.json')
      return json(res, 200, { id: 'community.mystreamer', version: '0.1.0', name: 'Usenet Streaming',
        description: 'Stream Usenet releases from your own providers', resources: ['stream'], types: ['movie', 'series'],
        idPrefixes: ['tt'], catalogs: [], behaviorHints: { configurable: false } });
    const sm = /^\/stream\/(movie|series)\/([^/]+)\.json$/.exec(p);
    if (sm) {
      const type = sm[1], id = decodeURIComponent(sm[2]);
      const max = cfg.settings.maxSizeGB * 1024 ** 3;
      const hits = (await findStreams(cfg.indexers, type, id))
        .filter((h) => !max || h.size <= max)
        .sort((a, b) => resOf(b.title) - resOf(a.title) || b.size - a.size)
        .slice(0, cfg.settings.maxResults);
      const base = origin(req);
      return json(res, 200, { streams: hits.map((h) => {
        const r = resOf(h.title);
        return { name: `Usenet Streaming${r ? '\n' + r + 'p' : ''}`,
          title: `${h.title}\n${(h.size / 2 ** 30).toFixed(2)} GB  ${h.indexer}`,
          url: `${base}/${KEY}/play?n=${Buffer.from(h.nzb).toString('base64url')}`,
          behaviorHints: { notWebReady: true, bingeGroup: `mystreamer-${r}` } };
      }) });
    }

    // ---- Setup API ----
    if (p === '/api/config')
      return json(res, 200, { ...publicCfg(), addon: `${origin(req)}/${KEY}/manifest.json` });
    if (p === '/api/save' && req.method === 'POST') {
      const { kind, item } = await readJson(req);
      if (kind === 'settings') {
        cfg.settings = { maxSizeGB: Math.max(0, Number(item.maxSizeGB) || 0), maxResults: Math.min(60, Math.max(1, Number(item.maxResults) || 20)) };
      } else if (kind === 'provider') {
        const old = cfg.providers.find((x) => x.id === item.id);
        if (!item.host) throw new Error('Host is required');
        const v: Prov = { id: old?.id ?? rid(), name: item.name || item.host, host: String(item.host).trim(), port: Number(item.port) || 563,
          tls: !!item.tls, username: item.username || undefined, password: item.password || old?.password,
          maxConnections: Math.min(100, Math.max(1, Number(item.maxConnections) || 20)), isBackup: !!item.isBackup };
        old ? Object.assign(old, v) : cfg.providers.push(v);
        resetPool();
      } else if (kind === 'indexer') {
        const old = cfg.indexers.find((x) => x.id === item.id);
        if (!/^https?:\/\//.test(item.url ?? '')) throw new Error('Indexer URL must start with http:// or https://');
        const v: Idx = { id: old?.id ?? rid(), name: item.name || new URL(item.url).host, url: String(item.url).trim(), apiKey: item.apiKey || old?.apiKey || '' };
        old ? Object.assign(old, v) : cfg.indexers.push(v);
      } else throw new Error('Unknown kind');
      save(); return json(res, 200, publicCfg());
    }
    if (p === '/api/delete' && req.method === 'POST') {
      const { kind, id } = await readJson(req);
      if (kind === 'provider') { cfg.providers = cfg.providers.filter((x) => x.id !== id); resetPool(); }
      else if (kind === 'indexer') cfg.indexers = cfg.indexers.filter((x) => x.id !== id);
      save(); return json(res, 200, publicCfg());
    }
    if (p === '/api/test' && req.method === 'POST') {
      const { kind, id } = await readJson(req);
      const target = kind === 'provider' ? cfg.providers.find((x) => x.id === id) : cfg.indexers.find((x) => x.id === id);
      if (!target) throw new Error('Not found');
      return json(res, 200, { ok: true, message: await (kind === 'provider' ? testProvider(target as Prov) : testIndexer(target as Idx)) });
    }

    // ---- Watch UI API ----
    if (p === '/api/search') {
      if (!cfg.indexers.length) return json(res, 501, { error: 'Add an indexer in Setup first, or use the NZB link tab.' });
      const { hits, errors } = await searchAllDetailed(cfg.indexers, { t: 'search', q: url.searchParams.get('q') ?? '' });
      if (!hits.length && errors.length) return json(res, 502, { error: errors.join('; ') });
      return json(res, 200, hits);
    }
    if (p === '/api/sessions') return json(res, 200, [...sessions.values()].sort((a, b) => b.last - a.last).map(info));
    if (p === '/api/add') return json(res, 200, info(await addNzb(url.searchParams.get('nzb') ?? '')));

    // ---- Playback ----
    if (p === '/play') { // add the NZB, then redirect to the byte-serving URL
      const n = url.searchParams.get('n');
      const s = await addNzb(n ? Buffer.from(n, 'base64url').toString() : url.searchParams.get('nzb') ?? '');
      return void res.writeHead(302, { Location: `/${KEY}/stream/${s.nzb.hash}/${encodeURIComponent(s.filename)}` }).end();
    }
    const m = /^\/stream\/([0-9a-f]+)\//.exec(p);
    if (m) {
      const s = sessions.get(m[1]);
      if (!s) return void res.writeHead(404).end('Session expired. Start playback again.');
      return serve(req, res, s);
    }
    res.writeHead(404).end('not found');
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 502;
    logger.warn({ err, status }, 'request failed');
    if (!res.headersSent) return void json(res, status, { error: (err as Error).message });
    res.end();
  }
});

setInterval(() => { for (const [k, s] of sessions) if (Date.now() - s.last > 60 * 60_000) sessions.delete(k); }, 5 * 60_000).unref();

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    logger.info({ sig }, 'shutting down');
    pool?.close();
    void cache.close().catch(() => {});
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}

const port = Number(env.PORT ?? 8787);
server.listen(port, () => {
  logger.info({ port }, 'listening');
  console.log(`\n  Open:  http://localhost:${port}/?key=${KEY}\n  Addon: <your-public-url>/${KEY}/manifest.json\n`);
});
export { addNzb, server };
