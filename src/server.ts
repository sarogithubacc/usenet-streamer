import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { createLogger } from './logging/logger.js';
import { DEFAULT_ENGINE_OPTIONS, type ProviderConfig } from './usenet/types.js';
import { MultiProviderPool } from './usenet/pool/multi-provider-pool.js';
import { SegmentCache } from './usenet/pool/segment-cache.js';
import { StatsAccumulator } from './usenet/stats/accumulator.js';
import { FileStream } from './usenet/pool/file-stream.js';
import { parseNzb } from './usenet/nzb/parse.js';
import type { Nzb, NzbFile } from './usenet/nzb/model.js';

const logger = createLogger('server');
const env = process.env;

const provider: ProviderConfig = {
  id: 'main',
  host: env.NNTP_HOST ?? 'localhost',
  port: Number(env.NNTP_PORT ?? 563),
  tls: (env.NNTP_TLS ?? '1') === '1',
  tlsSkipVerify: env.NNTP_TLS_SKIP_VERIFY === '1',
  username: env.NNTP_USER,
  password: env.NNTP_PASS,
  maxConnections: Number(env.NNTP_CONNS ?? 20),
  pipelineDepth: Number(env.NNTP_PIPELINE ?? 1),
  priority: 0,
};

const cacheGb = Number(env.CACHE_GB ?? 2);
const options = {
  ...DEFAULT_ENGINE_OPTIONS,
  maxConcurrentDownloads: provider.maxConnections * (provider.pipelineDepth ?? 1),
  prefetchSegments: Number(env.PREFETCH ?? 32),
  segmentDiskCacheBytes: cacheGb * 1024 ** 3,
  segmentDiskCachePath: cacheGb > 0 ? (env.CACHE_DIR ?? './cache') : undefined,
};

const cache = new SegmentCache({
  arenaBytes: 64 * 1024 * 1024,
  diskBytes: cacheGb > 0 ? options.segmentDiskCacheBytes : 0,
  diskPath: options.segmentDiskCachePath,
  namespace: 'segments',
});
const pool = new MultiProviderPool([provider], options, cache, new StatsAccumulator());

const VIDEO_RE = /\.(mkv|mp4|m4v|avi|ts|webm)$/i;
const MIME: Record<string, string> = {
  mkv: 'video/x-matroska', mp4: 'video/mp4', m4v: 'video/mp4',
  avi: 'video/x-msvideo', ts: 'video/mp2t', webm: 'video/webm',
};

interface Session { nzb: Nzb; file: NzbFile; stream: FileStream; filename: string; last: number }
const sessions = new Map<string, Session>();

async function addNzb(nzbUrl: string): Promise<Session> {
  const res = await fetch(nzbUrl);
  if (!res.ok) throw new Error(`NZB fetch failed: ${res.status}`);
  const nzb = await parseNzb(Buffer.from(await res.arrayBuffer()));
  const existing = sessions.get(nzb.hash);
  if (existing) { existing.last = Date.now(); return existing; }

  const videos = nzb.files
    .filter((f) => f.filename && VIDEO_RE.test(f.filename))
    .sort((a, b) => b.encodedSize - a.encodedSize);
  const file = videos[0];
  if (!file) {
    const names = nzb.files.map((f) => f.filename ?? f.subject).slice(0, 5).join(', ');
    throw new Error(`No plain video file in NZB (RAR/obfuscated not supported yet). Files: ${names}`);
  }
  const stream = new FileStream(
    pool,
    { segments: file.segments, filename: file.filename },
    nzb.hash,
    options
  );
  await stream.open();
  const s: Session = { nzb, file, stream, filename: file.filename!, last: Date.now() };
  sessions.set(nzb.hash, s);
  logger.info({ hash: nzb.hash, file: s.filename, size: stream.size() }, 'session opened');
  return s;
}

function serve(req: http.IncomingMessage, res: http.ServerResponse, s: Session) {
  const size = s.stream.size();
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

const KEY = env.KEY;
const PUB = path.resolve(env.PUBLIC_DIR ?? 'public');
const json = (res: http.ServerResponse, code: number, body: unknown) =>
  res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
const info = (s: Session) => ({ hash: s.nzb.hash, filename: s.filename, size: s.stream.size(),
  url: `/stream/${s.nzb.hash}/${encodeURIComponent(s.filename)}` });
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/' || url.pathname === '/index.html')
      return void res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(fs.readFileSync(path.join(PUB, 'index.html')));
    if (KEY && url.searchParams.get('key') !== KEY) return void res.writeHead(401).end('unauthorized');

    if (url.pathname === '/api/sessions')
      return json(res, 200, [...sessions.values()].sort((a, b) => b.last - a.last).map(info));
    if (url.pathname === '/api/add')
      return json(res, 200, info(await addNzb(url.searchParams.get('nzb') ?? '')));
    if (url.pathname === '/api/search') {
      if (!env.PROWLARR_URL || !env.PROWLARR_KEY)
        return json(res, 501, { error: 'Search is off. Set PROWLARR_URL and PROWLARR_KEY, or use the NZB link tab.' });
      const q = encodeURIComponent(url.searchParams.get('q') ?? '');
      const r = await fetch(`${env.PROWLARR_URL}/api/v1/search?query=${q}&type=search&limit=60`, { headers: { 'X-Api-Key': env.PROWLARR_KEY } });
      if (!r.ok) throw new Error(`Prowlarr returned ${r.status}`);
      const items = (await r.json()) as any[];
      return json(res, 200, items.filter((i) => i.protocol === 'usenet' && i.downloadUrl)
        .map((i) => ({ title: i.title, size: i.size, indexer: i.indexer, age: i.age, nzb: i.downloadUrl })));
    }
    // /play?nzb=<url>  -> adds the NZB and redirects to the byte-serving URL
    if (url.pathname === '/play') {
      const s = await addNzb(url.searchParams.get('nzb') ?? '');
      const q = KEY ? `?key=${encodeURIComponent(KEY)}` : '';
      return void res.writeHead(302, { Location: `/stream/${s.nzb.hash}/${encodeURIComponent(s.filename)}${q}` }).end();
    }
    // /stream/<hash>/<filename>  -> HTTP range serving
    const m = /^\/stream\/([0-9a-f]+)\//.exec(url.pathname);
    if (m) {
      const s = sessions.get(m[1]);
      if (!s) return void res.writeHead(404).end('unknown session; hit /play?nzb=... first');
      return serve(req, res, s);
    }
    res.writeHead(404).end('not found');
  } catch (err) {
    logger.warn({ err }, 'request failed');
    if (!res.headersSent) return void json(res, 502, { error: (err as Error).message });
    res.end();
  }
});

// drop idle sessions
setInterval(() => {
  for (const [k, s] of sessions) if (Date.now() - s.last > 60 * 60_000) sessions.delete(k);
}, 5 * 60_000).unref();

const port = Number(env.PORT ?? 8787);
server.listen(port, () => logger.info({ port }, 'listening'));
export { addNzb, server };
