import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import crypto from 'node:crypto';
import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';
import { URL } from 'node:url';
import { cfg, save, publicCfg, dataDir, type Prov, type Idx } from './config.js';
import { searchAllDetailed, findStreams, testIndexer, resOf } from './indexers.js';
import { createLogger } from './logging/logger.js';
import { DEFAULT_ENGINE_OPTIONS, type ProviderConfig } from './usenet/types.js';
import { MultiProviderPool } from './usenet/pool/multi-provider-pool.js';
import { SegmentCache } from './usenet/pool/segment-cache.js';
import { StatsAccumulator } from './usenet/stats/accumulator.js';
import { systemStats, versionInfo } from './system-stats.js';
import { StatsStore } from './stats-store.js';
import { recentLogs, recordActivity, seedRecentLogs, setActivityStore, clearRecentLogs, activityCount, ACTIVITY_RETENTION_MS } from './logging/recent.js';
import { FileStream } from './usenet/pool/file-stream.js';
import { parseNzb } from './usenet/nzb/parse.js';
import {
  HoleAccumulator, HoleByteMap, MatroskaVoidPlan, classifyHoles,
  deserializeHoles,
  MAX_PAD_FILE_BYTES_RATIO, MAX_PAD_RUN_BYTES, MAX_PAD_TOTAL_BYTES,
  type HoleHooks,
} from './usenet/holes.js';
import {
  openArchiveNzbVideo,
  pickVideoFile,
  hasArchiveContent,
  looksLikeSample,
  detectPlainMedia,
  openJoinedMediaNzb,
  recoverPar2Names,
} from './usenet/pool/archive-adapter.js';
import { extensionForFormat } from './usenet/pool/file-type.js';
import { wrapMatroskaHoleFill } from './usenet/ebml/hole-fill-transform.js';
import { trackSeekableStream } from './usenet/pool/tracked-stream.js';
import { definitiveLossKind } from './usenet/nntp/errors.js';
import { NotStreamableError, ArchiveEncryptedError, ArchiveBadPasswordError } from './usenet/pool/archive/errors.js';
import { NzbScanError } from './usenet/nzb/scan.js';
import {
  isBlockedUrl, markBlockedUrl, loadHoles, queueHoleSave, clearBlocklist,
  getPrecheck, setPrecheck, clearPrechecks,
} from './release-store.js';
import { precheckNzb } from './usenet/precheck.js';
import { NuvioEngineClient, providerToEngineUrl } from './nuvio-engine.js';
import type { SeekableStream } from './usenet/pool/file-stream.js';
import type { Nzb, NzbFile } from './usenet/nzb/model.js';

const logger = createLogger('server');
const env = process.env;

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
/** Compact size for one-line activity entries. */
const fmtSize = (n: number) =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB`
    : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB`
      : `${Math.max(1, Math.round(n / 1024))} KB`;
/** Indexer host only: never put an NZB URL (and its API key) in the UI log. */
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return 'indexer'; } };
/** One-decimal elapsed seconds (0.4s, 2.1s) for startup/download timings. */
const elapsedSec = (startedAt: number) => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
/** Dashboard activity filters. */
const ACTIVITY_WINDOWS = { '24h': 86_400_000, '10d': ACTIVITY_RETENTION_MS } as const;
type ActivityRange = keyof typeof ACTIVITY_WINDOWS;
const cacheGb = num(env.CACHE_GB, 2);
const prefetch = Math.min(512, Math.max(1, Math.floor(num(env.PREFETCH, 32))));
const cacheDir = env.CACHE_DIR ?? path.join(dataDir, 'cache');
const cache = new SegmentCache({ arenaBytes: 64 * 1024 * 1024, diskBytes: cacheGb * 1024 ** 3,
  diskPath: cacheGb > 0 ? cacheDir : undefined, namespace: 'segments' });
const statsStore = new StatsStore(path.join(dataDir, 'stats.db'));
// Restore the dashboard's 10-day activity history, then mirror new entries.
seedRecentLogs(statsStore.activity(Date.now() - ACTIVITY_RETENTION_MS, 5000));
setActivityStore({
  append: (entry) => statsStore.appendActivity(entry),
  clear: () => statsStore.clearActivity(),
});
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
function resetPool() {
  if (pool) {
    snapshotStats();
    pool.close();
  }
  pool = undefined;
  for (const h of [...sessions.keys()]) dropSession(h);
}

// ---- listing-time release pre-check ---------------------------------------
// STAT a spread of articles before offering a release, so dead posts are not
// listed. Leading candidates are checked inline under a tight budget (verdicts
// are cached, so repeat listings are instant); the rest are verified in the
// background and dropped from the next listing.
const precheckOn = (env.PRECHECK ?? '1') !== '0';
const precheckSync = Math.max(0, Math.min(8, Math.floor(num(env.PRECHECK_SYNC, 2))));
const precheckBudgetMs = Math.max(200, Math.min(10_000, num(env.PRECHECK_BUDGET_MS, 1_500)));
const precheckBackground = Math.max(0, Math.min(16, Math.floor(num(env.PRECHECK_BACKGROUND, 8))));
const precheckInflight = new Map<string, Promise<'ok' | 'dead' | 'unknown'>>();
const precheckQueue: string[] = [];
let precheckRunning = 0;

/** Reject as soon as `signal` aborts, leaving the underlying work to finish. */
function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); }
    );
  });
}

async function runPrecheck(
  nzbUrl: string,
  signal?: AbortSignal
): Promise<'ok' | 'dead' | 'unknown'> {
  try {
    const nzb = await abortable(parseNzbCached(nzbUrl), signal);
    const result = await precheckNzb(nzb, getPool(), signal);
    // Never persist a verdict cut short by the inline budget; let the
    // background pass retry it instead of suppressing checks for 10 minutes.
    if (!signal?.aborted) setPrecheck(nzbUrl, result);
    return result.verdict;
  } catch {
    // No provider, expired budget, or transient failure: keep the release.
    return 'unknown';
  }
}

function pumpPrecheck(): void {
  while (precheckRunning < 2 && precheckQueue.length) {
    const nzbUrl = precheckQueue.shift()!;
    if (getPrecheck(nzbUrl) || precheckInflight.has(nzbUrl)) continue;
    precheckRunning++;
    const p = runPrecheck(nzbUrl).finally(() => {
      precheckRunning--;
      precheckInflight.delete(nzbUrl);
      pumpPrecheck();
    });
    precheckInflight.set(nzbUrl, p);
    void p;
  }
}

/** Queue background checks, bounded so a catalog refresh cannot storm STATs. */
function schedulePrecheck(urls: string[]): void {
  let queued = 0;
  for (const nzbUrl of urls) {
    if (queued >= precheckBackground || precheckQueue.length >= 64) break;
    if (getPrecheck(nzbUrl) || precheckInflight.has(nzbUrl) || precheckQueue.includes(nzbUrl)) continue;
    precheckQueue.push(nzbUrl);
    queued++;
  }
  pumpPrecheck();
}

/**
 * Drop releases whose cached verdict is `dead`, inline-check the leading
 * candidates, and queue the rest for background verification.
 */
async function precheckListing(urls: string[]): Promise<{ dead: Set<string> }> {
  const dead = new Set<string>();
  const uncached: string[] = [];
  for (const nzbUrl of urls) {
    const verdict = getPrecheck(nzbUrl)?.verdict;
    if (verdict === 'dead') dead.add(nzbUrl);
    else if (!verdict) uncached.push(nzbUrl);
  }
  if (!precheckOn || !cfg.providers.length) return { dead };

  const inline = Math.min(precheckSync, uncached.length);
  if (inline > 0) {
    const batch = uncached.slice(0, inline);
    const signal = AbortSignal.timeout(precheckBudgetMs);
    const verdicts = await Promise.all(batch.map((u) => runPrecheck(u, signal)));
    verdicts.forEach((v, i) => { if (v === 'dead') dead.add(batch[i]); });
  }
  schedulePrecheck(uncached);
  return { dead };
}

/** Fold the current accumulators into the SQLite daily rollup. */
function snapshotStats(): void {
  if (!pool) return;
  const t = pool.stats.totals();
  const c = pool.stats.cache();
  statsStore.record({
    bytesDownloaded: t.bytesDownloaded,
    bytesServed: t.bytesServed,
    streamsOpened: t.streamsOpened,
    articles: t.articles,
    errors: t.errors,
    cacheHits: c.hits,
    cacheMisses: c.misses,
  });
}

let lastSnapshotAt = 0;
/** Persist at most every 5s on dashboard polls, plus on the 30s timer. */
function maybeSnapshot(force = false): void {
  const now = Date.now();
  if (!force && now - lastSnapshotAt < 5_000) return;
  lastSnapshotAt = now;
  snapshotStats();
}

/** Persist a session's display metadata so "Recent" survives restarts. */
function rememberSession(s: Session): void {
  statsStore.rememberSession({
    hash: s.nzb.hash,
    filename: s.filename,
    size: s.size,
    cachedLayout: s.cachedLayout,
    last: s.last,
  });
}

const MIME: Record<string, string> = {
  mkv: 'video/x-matroska', mka: 'audio/x-matroska', mp4: 'video/mp4', m4v: 'video/mp4',
  avi: 'video/x-msvideo', ts: 'video/mp2t', m2ts: 'video/mp2t', webm: 'video/webm',
  mov: 'video/quicktime', wmv: 'video/x-ms-wmv', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4',
};

interface Session {
  nzb: Nzb;
  file: NzbFile;
  /** Absent for Nuvio-engine sessions, which are proxied in serveNuvio. */
  stream?: SeekableStream;
  filename: string;
  size: number;
  last: number;
  nzbUrl: string;
  holeBytes: HoleByteMap;
  voidPlan: MatroskaVoidPlan;
  matroska: boolean;
  /** Archive sessions only: rebuilt from the persisted inspect layout. */
  cachedLayout?: boolean;
  /** Set when the Nuvio engine sidecar owns playback for this session. */
  engine?: { id: string; path: string };
}
const sessions = new Map<string, Session>();

/**
 * Nuvio engine sidecar (opt-in, off by default): when USE_NUVIO_ENGINE=1,
 * /play opens sessions on the vendored Go engine and falls back to the
 * built-in TS engine on any engine failure. See nuvio-engine.ts / go/README.md.
 */
const useNuvioEngine = env.USE_NUVIO_ENGINE === '1';
const nuvioEngine = useNuvioEngine
  ? new NuvioEngineClient(
      env.NUVIO_ENGINE_BIN ?? '/usr/local/bin/nuvio-usenet',
      Math.min(512, Math.max(64, Math.floor(num(env.NUVIO_ENGINE_MEMORY_MIB, 256)))),
      path.join(dataDir, 'nzb-cache')
    )
  : null;
const pendingNuvioOpens = new Map<string, Promise<Session | null>>();
/** NZB source URL by parsed hash, for the loopback route the engine fetches. */
const nzbUrlByHash = new Map<string, string>();

/** Remove a session and close its engine session (if any). */
function dropSession(hash: string): boolean {
  const s = sessions.get(hash);
  if (!s) return false;
  sessions.delete(hash);
  nzbUrlByHash.delete(hash);
  if (s.engine && nuvioEngine) void nuvioEngine.closeSession(s.engine.id);
  return true;
}
/** Live reader registry backing the idle reaper (stream ids → Readable). */
const liveReaders = new Map<number, Readable>();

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
    const started = Date.now();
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
          recordActivity('nzb', `NZB downloaded · ${fmtSize(buf.length)} in ${elapsedSec(started)} · ${hostOf(nzbUrl)}`);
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
      recordActivity('nzb', `NZB download failed · using cached copy${lastStatus ? ` (HTTP ${lastStatus})` : ''} after ${elapsedSec(started)}`, 'warn');
      return stale;
    }
    if (lastStatus && !lastErr) {
      recordActivity('nzb', `NZB download failed · HTTP ${lastStatus} after ${elapsedSec(started)} · ${hostOf(nzbUrl)}`, 'error');
      throw new HttpError(`NZB fetch failed: ${lastStatus} (indexer rate limit, try again shortly)`, lastStatus === 429 ? 503 : 502);
    }
    recordActivity('nzb', `NZB download failed · ${(lastErr as Error)?.message ?? 'network error'} after ${elapsedSec(started)} · ${hostOf(nzbUrl)}`, 'error');
    throw new HttpError(`NZB fetch failed: ${(lastErr as Error)?.message ?? 'network error'}`, 503);
  })();
  nzbInFlight.set(nzbUrl, p);
  return p.finally(() => nzbInFlight.delete(nzbUrl));
}

const pendingExtractions = new Map<string, Promise<Session>>();

// Parsing a multi-MB NZB on every play is wasteful; the raw bytes are cached
// and so is the parsed model (bounded, TTL'd).
const PARSE_CACHE_TTL_MS = 7 * 24 * 60 * 60_000;
const parsedMemory = new Map<string, { nzb: Nzb; at: number }>();
async function parseNzbCached(nzbUrl: string): Promise<Nzb> {
  const hit = parsedMemory.get(nzbUrl);
  if (hit && Date.now() - hit.at < PARSE_CACHE_TTL_MS) {
    parsedMemory.delete(nzbUrl);
    parsedMemory.set(nzbUrl, hit);
    return hit.nzb;
  }
  const nzb = await parseNzb(await fetchNzb(nzbUrl));
  parsedMemory.set(nzbUrl, { nzb, at: Date.now() });
  while (parsedMemory.size > 32) parsedMemory.delete(parsedMemory.keys().next().value!);
  return nzb;
}

/** Definitive release-level failure (as opposed to a transient network error). */
function isReleaseFailure(err: unknown): boolean {
  if (definitiveLossKind(err) !== undefined) return true;
  return (
    err instanceof NotStreamableError ||
    err instanceof NzbScanError ||
    err instanceof ArchiveEncryptedError ||
    err instanceof ArchiveBadPasswordError ||
    (err instanceof HttpError && err.status === 422)
  );
}

function isMatroska(name: string): boolean {
  return /\.(mkv|mka|webm)$/i.test(name);
}

/**
 * Try to open this release on the Nuvio engine sidecar. Returns the session
 * on success, null on any failure (caller falls through to the built-in TS
 * engine, so enabling the sidecar never regresses a playable release).
 * Providers map to engine server URLs in config order (priority = index,
 * path = connection allowance); credentials stay inside the URL and are
 * never logged. Self-signed-TLS providers (tlsSkipVerify) may fail cert
 * verification in the engine and simply fall back per release.
 */
async function tryOpenNuvio(nzbUrl: string, nzb: Nzb, started: number): Promise<Session | null> {
  if (!nuvioEngine) return null;
  const providers = cfg.providers.filter((p) => (p as ProviderConfig).enabled !== false);
  if (!providers.length) return null;
  nzbUrlByHash.set(nzb.hash, nzbUrl);
  try {
    const servers = providers.map((p, i) =>
      providerToEngineUrl({
        host: p.host,
        port: p.port,
        tls: p.tls,
        username: p.username,
        password: p.password,
        maxConnections: p.maxConnections,
        priority: i,
      })
    );
    const opened = await nuvioEngine.openSession({
      // The engine fetches the NZB from this shell's loopback cache route
      // (/internal/nzb/<hash>.nzb) instead of the indexer: the shell already
      // downloaded it above, and indexers rate-limit live re-fetches hard
      // (the engine has no retry). allowPrivateNetwork permits the loopback
      // fetch (the engine still blocks link-local/metadata addresses).
      nzbUrl: `http://127.0.0.1:${Number(env.PORT ?? 8787)}/internal/nzb/${nzb.hash}.nzb?token=${nuvioEngine.controlToken}`,
      servers,
      config: {
        profile: 'throughput',
        maxConnections: providers.reduce((n, p) => n + Math.max(1, p.maxConnections || 1), 0),
        fastNZBFetch: true,
        cacheNZB: true,
        allowPrivateNetwork: true,
        holeFilling: true,
        maxMissingArticles: 50,
        maxConsecutiveMissing: 4,
      },
    });
    const s: Session = {
      nzb,
      file: nzb.files[0]!,
      filename: opened.filename,
      size: opened.size,
      last: Date.now(),
      nzbUrl,
      holeBytes: new HoleByteMap(),
      voidPlan: new MatroskaVoidPlan(),
      matroska: isMatroska(opened.filename),
      engine: { id: opened.id, path: opened.path },
    };
    sessions.set(nzb.hash, s);
    rememberSession(s);
    logger.info({ hash: nzb.hash, file: s.filename, size: s.size }, 'nuvio engine session opened');
    recordActivity(
      'play',
      `Stream started in ${elapsedSec(started)} · "${s.filename}" · ${fmtSize(s.size)} · nuvio engine`
    );
    return s;
  } catch (err) {
    logger.warn(
      { hash: nzb.hash, err: (err as Error)?.message },
      'nuvio engine open failed; falling back to built-in engine'
    );
    return null;
  }
}

/** Archive hole policy: window-byte space, with AIOStreams-style caps. */
function archiveHolePolicy(
  holeBytes: HoleByteMap,
  size: () => number,
  onFail?: () => void
) {
  let runBytes = 0;
  let runEnd = -1;
  let total = 0;
  return (info: { windowOffset: number; windowLength: number; kind: 'missing' | 'undecodable' }): 'pad' | 'fail' => {
    total += info.windowLength;
    const target = size();
    const over =
      (target > 0 && total > MAX_PAD_FILE_BYTES_RATIO * target) ||
      total > MAX_PAD_TOTAL_BYTES;
    runBytes = info.windowOffset === runEnd ? runBytes + info.windowLength : info.windowLength;
    runEnd = info.windowOffset + info.windowLength;
    if (over || runBytes > MAX_PAD_RUN_BYTES) {
      onFail?.();
      return 'fail';
    }
    holeBytes.add(info.windowOffset, info.windowLength);
    return 'pad';
  };
}

async function addNzb(nzbUrl: string): Promise<Session> {
  const started = Date.now();
  if (!/^https?:\/\//i.test(nzbUrl)) throw new HttpError('NZB link must start with http:// or https://', 400);
  const nzb = await parseNzbCached(nzbUrl);
  const existing = sessions.get(nzb.hash);
  if (existing) {
    // Log a genuine replay, not every player/seek retry (serve() updates last).
    if (Date.now() - existing.last > 10_000)
      recordActivity('play', `Stream resumed in ${elapsedSec(started)} · "${existing.filename}" · ${fmtSize(existing.size)}`);
    existing.last = Date.now();
    rememberSession(existing);
    return existing;
  }
  const pending = pendingExtractions.get(nzb.hash);
  if (pending) return pending;

  // Nuvio sidecar first (when enabled): concurrent duplicate plays share one
  // open; any failure falls through to the built-in engine below.
  if (nuvioEngine) {
    let ep = pendingNuvioOpens.get(nzb.hash);
    if (!ep) {
      ep = tryOpenNuvio(nzbUrl, nzb, started);
      pendingNuvioOpens.set(nzb.hash, ep);
    }
    try {
      const s = await ep;
      if (s) return s;
    } finally {
      if (pendingNuvioOpens.get(nzb.hash) === ep) pendingNuvioOpens.delete(nzb.hash);
    }
  }

  const holeBytes = new HoleByteMap();
  const voidPlan = new MatroskaVoidPlan();
  let archiveContent = hasArchiveContent(nzb);
  let file = pickVideoFile(nzb);
  let filenameOverride: string | undefined;
  // Fully obfuscated posts: recover real names from PAR2 before choosing a
  // file. This can turn an unknown set into a named media file or 7z set.
  if (!file && !archiveContent) {
    if (await recoverPar2Names(nzb, getPool())) {
      archiveContent = hasArchiveContent(nzb);
      file = pickVideoFile(nzb);
      if (
        file &&
        archiveContent &&
        (looksLikeSample(file.filename!) || file.encodedSize < 20 * 2 ** 20)
      ) {
        file = undefined;
      }
    }
  }
  // A tiny/sample plain file next to an archive (extras, proof clips) must not
  // shadow the feature that lives inside the archive.
  if (
    file &&
    archiveContent &&
    (looksLikeSample(file.filename!) || file.encodedSize < 20 * 2 ** 20)
  ) {
    file = undefined;
  }
  // Obfuscated posts carry random names; the container magic decides. A plain
  // probe that fails on every candidate (e.g. all leading heads dead) must not
  // veto the archive fallback below, but the error is remembered so a combined
  // failure still surfaces the original diagnosis.
  let plainProbeErr: unknown;
  if (!file && !archiveContent) {
    try {
      const detected = await detectPlainMedia(nzb, getPool());
      if (detected) {
        file = detected.file;
        const ext = extensionForFormat(detected.type.format);
        if (ext && !new RegExp(`\\.${ext}$`, 'i').test(file.filename ?? '')) {
          filenameOverride = `${file.filename || 'video'}.${ext}`;
        }
      }
    } catch (err) {
      plainProbeErr = err;
      logger.debug(
        { hash: nzb.hash, err: (err as Error)?.message },
        'plain media probe failed; falling through to archive inspection'
      );
    }
  }
  if (!file && archiveContent) {
    // Numeric splits of a video (Movie.mkv.001...) are one concatenated file,
    // not an archive; the first chunk's magic disambiguates.
    const joined = await openJoinedMediaNzb(nzb, getPool(), options, undefined, holeBytes);
    if (joined) {
      const s: Session = {
        nzb, file: nzb.files[0], stream: joined.stream,
        filename: joined.filename, size: joined.size, last: Date.now(), nzbUrl,
        holeBytes, voidPlan, matroska: isMatroska(joined.filename),
      };
      sessions.set(nzb.hash, s);
      rememberSession(s);
      logger.info(
        { hash: nzb.hash, file: s.filename, size: s.size },
        'joined numeric-split session opened'
      );
      recordActivity('play', `Stream started in ${elapsedSec(started)} · "${s.filename}" · ${fmtSize(s.size)} · joined files`);
      return s;
    }
  }
  if (!file) {
    // No name-based video: this may still be an archive with obfuscated volume
    // names (RAR identity recovery) or a numeric-split archive. Archive open
    // inspects all supported sets and throws a definitive error if none play.
    const plainErr = plainProbeErr;
    const p = (async () => {
      let archiveSize = 0;
      try {
        const opened = await openArchiveNzbVideo(nzb, getPool(), options, {
          onHole: archiveHolePolicy(holeBytes, () => archiveSize, () => {
            markBlockedUrl(nzbUrl, 'archive damage exceeds pad caps');
          }),
          holeBytes,
        });
        archiveSize = opened.size;
        const s: Session = {
          nzb, file: nzb.files[0], stream: opened.stream,
          filename: opened.filename, size: opened.size, last: Date.now(), nzbUrl,
          holeBytes, voidPlan, matroska: isMatroska(opened.filename),
          cachedLayout: opened.cached,
        };
        sessions.set(nzb.hash, s);
        rememberSession(s);
        logger.info(
          { hash: nzb.hash, file: s.filename, size: s.size, cachedLayout: opened.cached },
          'archive session opened'
        );
        recordActivity(
          'play',
          `Stream started in ${elapsedSec(started)} · "${s.filename}" · ${fmtSize(s.size)}${opened.cached ? ' · cached layout' : ' · archive'}`
        );
        return s;
      } catch (archiveErr) {
        // When plain probing already established dead/undesired articles, keep
        // surfacing that diagnosis (it feeds failover + blocklisting) rather than
        // letting the archive fallback mask it.
        if (plainErr !== undefined) throw plainErr;
        throw archiveErr;
      }
    })();
    pendingExtractions.set(nzb.hash, p);
    try { return await p; } finally { pendingExtractions.delete(nzb.hash); }
  }

  // Survive isolated dead articles: zero-fill small confirmed holes instead of
  // killing the whole stream, but fail once damage exceeds the policy caps.
  // The first article contains the container header, so pad never helps there:
  // fail fast and let /play try the next candidate release.
  const fileIndex = nzb.files.indexOf(file);
  const targetKey = `f:${fileIndex}`;
  const holeMap = new HoleAccumulator();
  holeMap.load(deserializeHoles(await loadHoles(nzb.hash, targetKey)));
  let targetSize = 0;
  const segBytes = Math.max(1, Math.round(file.encodedSize / Math.max(1, file.segments.length)));
  const holes: HoleHooks = {
    onHole: (info) => {
      if (info.segmentIndex === undefined) return 'pad';
      if (info.segmentIndex === 0) return 'fail';
      holeMap.add(info.nzbFileIndex, info.segmentIndex);
      const verdict = classifyHoles(
        holeMap.runsForFiles(new Set([info.nzbFileIndex])),
        targetSize || undefined,
        segBytes
      );
      if (verdict === 'failed') {
        markBlockedUrl(nzbUrl, 'damage exceeds pad caps');
        return 'fail';
      }
      if (info.targetOffset !== undefined) holeBytes.add(info.targetOffset, info.bytes);
      queueHoleSave(nzb.hash, targetKey, holeMap.runsForFiles(new Set([info.nzbFileIndex])));
      return 'pad';
    },
    knownHoles: (i) => {
      const set = holeMap.indicesForFile(i);
      return set.size > 0 ? set : undefined;
    },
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
  const filename = filenameOverride ?? file.filename!;
  const s: Session = {
    nzb, file, stream, filename, size: stream.size(), last: Date.now(), nzbUrl,
    holeBytes, voidPlan, matroska: isMatroska(filename),
  };
  sessions.set(nzb.hash, s);
  rememberSession(s);
  logger.info({ hash: nzb.hash, file: s.filename, size: s.size }, 'session opened');
  recordActivity('play', `Stream started in ${elapsedSec(started)} · "${s.filename}" · ${fmtSize(s.size)}`);
  return s;
}

/**
 * Serve a Nuvio-engine session by proxying the Range request to the engine's
 * loopback capability URL. A 404 from the engine (e.g. it restarted and lost
 * the session) drops the shell session so the next /play reopens cleanly.
 */
function serveNuvio(req: http.IncomingMessage, res: http.ServerResponse, s: Session) {
  s.last = Date.now();
  if (!nuvioEngine || !nuvioEngine.port || !s.engine) {
    res.writeHead(502, { 'Content-Type': 'text/plain' }).end('engine unavailable');
    return;
  }
  const headers: Record<string, string> = {};
  if (typeof req.headers.range === 'string') headers.range = req.headers.range;
  if (typeof req.headers['if-range'] === 'string') headers['if-range'] = req.headers['if-range'];
  const up = http.request(
    {
      host: '127.0.0.1',
      port: nuvioEngine.port,
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      path: encodeURI(s.engine.path),
      headers,
    },
    (upRes) => {
      if (upRes.statusCode === 404) dropSession(s.nzb.hash);
      const out: Record<string, string | string[] | number | undefined> = {};
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
        const v = upRes.headers[k];
        if (v !== undefined) out[k] = v;
      }
      if (!out['content-type']) {
        const ext = s.filename.split('.').pop()!.toLowerCase();
        out['content-type'] = MIME[ext] ?? 'application/octet-stream';
      }
      res.writeHead(upRes.statusCode ?? 502, out);
      if (req.method === 'HEAD') {
        upRes.resume();
        res.end();
        return;
      }
      upRes.on('error', () => res.destroy());
      upRes.pipe(res);
    }
  );
  up.on('error', (err) => {
    logger.warn({ hash: s.nzb.hash, err: (err as Error)?.message }, 'nuvio stream proxy error');
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' }).end('engine upstream error');
    else res.destroy();
  });
  res.on('close', () => up.destroy());
  up.end();
}

function serve(req: http.IncomingMessage, res: http.ServerResponse, s: Session) {
  if (s.engine) return serveNuvio(req, res, s);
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
  const tracked = trackSeekableStream(s.stream!, getPool().stats, s.nzb.hash, liveReaders);
  let rs = tracked.createReadStream({ start, end }, ac.signal);
  if (s.matroska) {
    rs = wrapMatroskaHoleFill(rs, {
      startOffset: start,
      fileSize: size,
      holes: s.holeBytes,
      plan: s.voidPlan,
      nzbHash: s.nzb.hash,
    });
  }
  rs.on('error', (err) => {
    logger.warn({ err }, 'read stream error');
    if (isReleaseFailure(err)) markBlockedUrl(s.nzbUrl, `${(err as Error)?.name}: ${(err as Error)?.message}`);
    res.destroy();
  });
  rs.pipe(res);
  s.last = Date.now();
}

const KEY = cfg.key;
/** Built React (MUI) UI served additively; vanilla UI stays as fallback. */
// The production image copies the UI to `ui-dist`; local/CI builds land in
// `ui/dist`. Prefer the deployed layout, then fall back to the dev output.
const REACT_DIST = path.resolve(
  env.PUBLIC_DIR_REACT ??
    (fs.existsSync(path.resolve('ui-dist', 'index.html')) ? 'ui-dist' : 'ui/dist')
);
const REACT_INDEX = path.join(REACT_DIST, 'index.html');
const reactAvailable = () => fs.existsSync(REACT_INDEX);

const REACT_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.map': 'application/json; charset=utf-8',
};

/** Resolve `rel` inside `root`, rejecting traversal. Returns null when escaping. */
function safeJoin(root: string, rel: string): string | null {
  const out = path.resolve(root, '.' + rel.replace(/^\/+/, '/'));
  if (out !== root && !out.startsWith(root + path.sep)) return null;
  return out;
}

/** Text assets worth compressing on the fly (fonts/images are already packed). */
const COMPRESSIBLE = /^(text\/|application\/(json|javascript)|image\/svg)/;
/** Compressed bodies keyed by path+mtime+encoding; hashed assets never change. */
const compressedAssets = new Map<string, Buffer>();

function compressedAsset(file: string, st: fs.Stats, enc: 'br' | 'gzip'): Buffer {
  const key = `${file}:${st.mtimeMs}:${st.size}:${enc}`;
  const hit = compressedAssets.get(key);
  if (hit) return hit;
  const raw = fs.readFileSync(file);
  const out =
    enc === 'br'
      ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
      : gzipSync(raw, { level: 6 });
  if (compressedAssets.size > 64) compressedAssets.clear();
  compressedAssets.set(key, out);
  return out;
}

function serveStaticFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: string,
  immutable = false
): boolean {
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { return false; }
  if (!st.isFile()) return false;
  const type = REACT_MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  const headers: Record<string, string | number> = {
    'Content-Type': type,
    // Vite emits content-hashed names under /assets, so they can be cached
    // forever; everything else keeps revalidating.
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    Vary: 'Accept-Encoding',
  };
  if (COMPRESSIBLE.test(type)) {
    const ae = String(req.headers['accept-encoding'] ?? '');
    const enc = /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : null;
    if (enc) {
      const body = compressedAsset(file, st, enc);
      headers['Content-Encoding'] = enc;
      headers['Content-Length'] = body.length;
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
      return true;
    }
  }
  headers['Content-Length'] = st.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') res.end();
  else fs.createReadStream(file).pipe(res);
  return true;
}

const json = (res: http.ServerResponse, code: number, body: unknown) =>
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
const info = (s: Session) => ({ hash: s.nzb.hash, filename: s.filename, size: s.size,
  cachedLayout: s.cachedLayout, url: `/stream/${s.nzb.hash}/${encodeURIComponent(s.filename)}` });

/** A play token carries the selected release plus fallbacks, in order. */
function playToken(nzbUrls: string[]): string {
  return Buffer.from(JSON.stringify({ u: nzbUrls })).toString('base64url');
}
function playCandidates(n: string | null, direct: string | null): string[] {
  const out: string[] = [];
  if (n) {
    try {
      const decoded = Buffer.from(n, 'base64url').toString();
      const parsed = JSON.parse(decoded);
      if (parsed && Array.isArray(parsed.u)) {
        for (const u of parsed.u) if (typeof u === 'string' && /^https?:\/\//i.test(u)) out.push(u);
      } else if (typeof parsed === 'string') {
        out.push(parsed);
      }
    } catch {
      const legacy = Buffer.from(n, 'base64url').toString();
      if (/^https?:\/\//i.test(legacy)) out.push(legacy);
    }
  }
  if (direct) out.push(direct);
  return [...new Set(out)].filter(Boolean);
}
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
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();
    const url = new URL(req.url ?? '/', 'http://x');
    let p = url.pathname;
    // Key can be a path prefix (/<key>/…), a bare /<key>, or a ?key= param.
    let keyed = url.searchParams.get('key') === KEY;
    if (p.startsWith(`/${KEY}/`)) { keyed = true; p = p.slice(KEY.length + 1); } // Stremio style: /<key>/manifest.json
    else if (p === `/${KEY}`) { keyed = true; p = '/'; }
    // ---- React (MUI) UI is the default page; vanilla kept as fallback ----
    const react = reactAvailable();
    // Built assets carry no secrets and are served before key checks.
    if (react && (p.startsWith('/assets/') || p === '/favicon.svg' || p === '/favicon.ico')) {
      const file = safeJoin(REACT_DIST, p);
      if (file && serveStaticFile(req, res, file, true)) return;
    }
    // SPA shell at /, /index.html, /<key>/, /<key>/index.html, /app, /<key>/app.
    const isIndex =
      p === '/' || p === '/index.html' ||
      p === '/app' || p === '/app/' || p === '/app/index.html';
    if (isIndex && react)
      return void res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        .end(fs.readFileSync(REACT_INDEX));

    // Internal NZB serving for the Nuvio engine (token-gated; see
    // tryOpenNuvio). Placed before the access-key gate on purpose: the
    // engine authenticates with its own control token instead.
    const internalNzb = /^\/internal\/nzb\/([0-9a-f]+)\.nzb$/.exec(p);
    if (internalNzb) {
      const expected = nuvioEngine?.controlToken ?? '';
      const given = url.searchParams.get('token') ?? '';
      const tokenOk =
        expected.length > 0 &&
        given.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
      const srcUrl = tokenOk ? nzbUrlByHash.get(internalNzb[1]) : undefined;
      if (!srcUrl) return void res.writeHead(404).end('not found');
      const buf = (await cachedNzb(srcUrl, true)) ?? (await fetchNzb(srcUrl).catch(() => undefined));
      if (!buf) return void res.writeHead(404).end('not found');
      return void res
        .writeHead(200, { 'Content-Type': 'application/x-nzb', 'Content-Length': buf.length })
        .end(req.method === 'HEAD' ? undefined : buf);
    }

    if (!keyed) return void json(res, 401, { error: 'Access key required' });

    // ---- Stremio addon ----
    if (p === '/manifest.json')
      return json(res, 200, { id: 'community.mystreamer', version: '0.1.0', name: 'Usenet Streaming',
        description: 'Stream Usenet releases from your own providers', resources: ['stream'], types: ['movie', 'series'],
        idPrefixes: ['tt'], catalogs: [], behaviorHints: { configurable: false } });
    const sm = /^\/stream\/(movie|series)\/([^/]+)\.json$/.exec(p);
    if (sm) {
      const type = sm[1], id = decodeURIComponent(sm[2]);
      const max = cfg.settings.maxSizeGB * 1024 ** 3;
      const started = Date.now();
      let hits: Awaited<ReturnType<typeof findStreams>>;
      try {
        hits = (await findStreams(cfg.indexers, type, id))
          .filter((h) => !max || h.size <= max)
          .sort((a, b) => resOf(b.title) - resOf(a.title) || b.size - a.size)
          .slice(0, cfg.settings.maxResults);
      } catch (err) {
        recordActivity('search', `Lookup failed after ${elapsedSec(started)} · ${id} · ${(err as Error)?.message ?? 'unknown error'}`, 'error');
        throw err;
      }
      const base = origin(req);
      // Blocklisted (proven unplayable) releases are not offered again.
      const visible = hits.filter((h) => !isBlockedUrl(h.nzb));
      const blocked = hits.length - visible.length;
      // Dead releases are also filtered before listing: cached verdicts
      // immediately, the leading candidates inline under a budget, the rest in
      // the background for the next lookup.
      const { dead } = await precheckListing(visible.map((h) => h.nzb));
      const offered = dead.size ? visible.filter((h) => !dead.has(h.nzb)) : visible;
      const deadCount = visible.length - offered.length;
      recordActivity(
        'search',
        `${type === 'movie' ? 'Movie' : 'Series'} ${id} · ${offered.length} stream${offered.length === 1 ? '' : 's'} in ${elapsedSec(started)}${blocked ? ` · ${blocked} blocked` : ''}${deadCount ? ` · ${deadCount} dead` : ''}`,
        offered.length ? 'info' : 'warn'
      );
      return json(res, 200, { streams: offered.map((h, i) => {
        const r = resOf(h.title);
        // The token carries this release first, then a few nearby alternatives,
        // so a dead/invalid release fails over inside /play instead of ending
        // playback. Cached NZBs make the first attempt cheap.
        const candidates = offered.slice(i, i + 5).map((x) => x.nzb);
        return { name: `Usenet Streaming${r ? '\n' + r + 'p' : ''}`,
          title: `${h.title}\n${(h.size / 2 ** 30).toFixed(2)} GB  ${h.indexer}`,
          url: `${base}/${KEY}/play?n=${playToken(candidates)}`,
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
        recordActivity('setup', `${old ? 'Updated' : 'Added'} provider "${v.name}"`);
        resetPool();
      } else if (kind === 'indexer') {
        const old = cfg.indexers.find((x) => x.id === item.id);
        if (!/^https?:\/\//.test(item.url ?? '')) throw new Error('Indexer URL must start with http:// or https://');
        const v: Idx = { id: old?.id ?? rid(), name: item.name || new URL(item.url).host, url: String(item.url).trim(), apiKey: item.apiKey || old?.apiKey || '' };
        old ? Object.assign(old, v) : cfg.indexers.push(v);
        recordActivity('setup', `${old ? 'Updated' : 'Added'} indexer "${v.name}"`);
      } else throw new Error('Unknown kind');
      save(); return json(res, 200, { ...publicCfg(), addon: `${origin(req)}/${KEY}/manifest.json` });
    }
    if (p === '/api/delete' && req.method === 'POST') {
      const { kind, id } = await readJson(req);
      const victim = kind === 'provider'
        ? (() => { const p = cfg.providers.find((x) => x.id === id); return p?.name || p?.host; })()
        : (() => { const i = cfg.indexers.find((x) => x.id === id); return i?.name || hostOf(i?.url ?? ''); })();
      if (kind === 'provider') { cfg.providers = cfg.providers.filter((x) => x.id !== id); resetPool(); }
      else if (kind === 'indexer') cfg.indexers = cfg.indexers.filter((x) => x.id !== id);
      if (victim) recordActivity('setup', `Removed ${kind} "${victim}"`);
      save(); return json(res, 200, { ...publicCfg(), addon: `${origin(req)}/${KEY}/manifest.json` });
    }
    if (p === '/api/test' && req.method === 'POST') {
      const { kind, id } = await readJson(req);
      const target = kind === 'provider' ? cfg.providers.find((x) => x.id === id) : cfg.indexers.find((x) => x.id === id);
      if (!target) throw new Error('Not found');
      const label = kind === 'provider'
        ? ((target as Prov).name || (target as Prov).host)
        : ((target as Idx).name || hostOf((target as Idx).url));
      const started = Date.now();
      try {
        const message = await (kind === 'provider' ? testProvider(target as Prov) : testIndexer(target as Idx));
        recordActivity(kind, `${kind === 'provider' ? 'Provider' : 'Indexer'} "${label}" connected in ${elapsedSec(started)}`);
        return json(res, 200, { ok: true, message });
      } catch (err) {
        const message = (err as Error)?.message ?? 'unknown error';
        recordActivity(kind, `${kind === 'provider' ? 'Provider' : 'Indexer'} "${label}" failed after ${elapsedSec(started)} · ${message}`, 'error');
        // Invalid credentials/URL is user-fixable input, not a server fault.
        throw new HttpError(message, 422);
      }
    }

    // ---- Playback + session API ----
    if (p === '/api/search') {
      if (!cfg.indexers.length) return json(res, 501, { error: 'Add an indexer in Setup first, or use the NZB link tab.' });
      const q = (url.searchParams.get('q') ?? '').trim().slice(0, 80);
      const started = Date.now();
      const { hits, errors } = await searchAllDetailed(cfg.indexers, { t: 'search', q });
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      if (!hits.length && errors.length) {
        recordActivity(
          'search',
          `Search "${q || 'everything'}" failed after ${secs}s · ${errors.length} indexer error${errors.length === 1 ? '' : 's'} · ${errors[0]}`,
          'error'
        );
        return json(res, 502, { error: errors.join('; ') });
      }
      recordActivity(
        'search',
        `Search "${q || 'everything'}" · ${hits.length} result${hits.length === 1 ? '' : 's'} in ${secs}s${errors.length ? ` · ${errors.length} indexer error${errors.length === 1 ? '' : 's'}` : ''}`,
        errors.length ? 'warn' : 'info'
      );
      return json(res, 200, hits);
    }
    if (p === '/api/sessions') return json(res, 200, [...sessions.values()].sort((a, b) => b.last - a.last).map(info));
    // Activity feed: filtered, newest-first, with counts for both tabs.
    if (p === '/api/activity') {
      const now = Date.now();
      const range: ActivityRange = url.searchParams.get('range') === '10d' ? '10d' : '24h';
      const counts = {
        '24h': activityCount(now - ACTIVITY_WINDOWS['24h']),
        '10d': activityCount(now - ACTIVITY_WINDOWS['10d']),
      };
      const limit = range === '10d' ? 1000 : 500;
      const entries = recentLogs(limit, undefined, now - ACTIVITY_WINDOWS[range]);
      return json(res, 200, {
        range,
        since: now - ACTIVITY_WINDOWS[range],
        counts,
        entries,
        truncated: entries.length < counts[range],
      });
    }
    if (p === '/api/activity/clear' && req.method === 'POST') {
      return json(res, 200, { cleared: clearRecentLogs() });
    }
    if (p === '/api/stats') {
      maybeSnapshot();
      let currentPool: MultiProviderPool | undefined;
      try { currentPool = getPool(); } catch { currentPool = undefined; }
      const stats = currentPool?.stats;
      const tiles = stats?.live() ?? {
        activeStreams: 0, currentBytesPerSec: 0, peakBytesPerSec: 0,
        articlesLastMinute: 0, errorsLastMinute: 0, bytesLastMinute: 0,
      };
      const streams = (stats?.liveStreams() ?? []).map((s) => ({
        id: s.id,
        nzbHash: s.nzbHash,
        filename: s.filename,
        size: s.size,
        start: s.start,
        bytesServed: s.bytesServed,
        bytesPerSec: s.bytesPerSec,
        openedAt: s.openedAt,
      }));
      const providers = stats
        ? cfg.providers.map((p) => ({
            ...stats.providerNow(p.id),
            name: p.name || p.host || p.id,
            isBackup: !!p.isBackup,
          }))
        : [];
      const poolInfo = currentPool?.poolInfo();
      const logicalCache = stats?.cache() ?? { hits: 0, misses: 0, hitRate: 0, arenaHits: 0, diskHits: 0 };
      const diskCache = cache.stats();
      const liveSessions = [...sessions.values()].sort((a, b) => b.last - a.last);
      const liveHashes = new Set(liveSessions.map((s) => s.nzb.hash));
      const recent = statsStore.recentSessions(30)
        .filter((s) => !liveHashes.has(s.hash))
        .map((s) => ({
          hash: s.hash,
          filename: s.filename,
          size: s.size,
          cachedLayout: s.cachedLayout,
          url: `/stream/${s.hash}/${encodeURIComponent(s.filename)}`,
          live: false,
        }));
      return json(res, 200, {
        tiles,
        streams,
        providers,
        sessions: [...liveSessions.map((s) => ({ ...info(s), live: true })), ...recent],
        cache: {
          ...diskCache,
          hits: logicalCache.hits,
          misses: logicalCache.misses,
          hitRate: logicalCache.hitRate,
          arenaHits: logicalCache.arenaHits,
          diskHits: logicalCache.diskHits,
        },
        pool: {
          providerCount: poolInfo?.providers.length ?? 0,
          globalDownloadsInUse: poolInfo?.globalDownloadsInUse ?? 0,
          globalDownloadMax: poolInfo?.globalDownloadMax ?? 0,
          globalDownloadsOnWire: poolInfo?.globalDownloadsOnWire ?? 0,
          globalDownloadsWaiting: poolInfo?.globalDownloadsWaiting ?? 0,
        },
        totals: stats?.totals() ?? {
          bytesDownloaded: 0, bytesServed: 0, streamsOpened: 0,
          articles: 0, errors: 0, startedAt: Date.now(),
        },
        bandwidth: statsStore.bandwidth(),
        system: systemStats(),
        version: versionInfo(),
        recentLogs: recentLogs(10),
        providersConfigured: cfg.providers.length > 0,
      });
    }
    if (p === '/api/sessions/close' && req.method === 'POST') {
      const body = await readJson(req).catch(() => ({}));
      const hash = typeof body?.hash === 'string' ? body.hash : '';
      let closed = 0;
      for (const [h] of sessions) {
        if (!hash || h === hash) {
          dropSession(h);
          closed++;
        }
      }
      return json(res, 200, { closed });
    }
    if (p === '/api/add') return json(res, 200, info(await addNzb(url.searchParams.get('nzb') ?? '')));
    if (p === '/api/blocked' && req.method === 'POST')
      return json(res, 200, { cleared: clearBlocklist(), prechecks: clearPrechecks() });

    // ---- Playback ----
    if (p === '/play') { // add the NZB, then redirect to the byte-serving URL
      const candidates = playCandidates(url.searchParams.get('n'), url.searchParams.get('nzb'));
      if (!candidates.length) throw new HttpError('Missing NZB link', 400);
      let s: Session | undefined;
      let lastErr: unknown;
      for (const candidate of candidates) {
        if (isBlockedUrl(candidate)) continue;
        try {
          s = await addNzb(candidate);
          break;
        } catch (err) {
          lastErr = err;
          if (!isReleaseFailure(err)) throw err;
          markBlockedUrl(candidate, `${(err as Error)?.name}: ${(err as Error)?.message}`);
          logger.warn(
            { err, remaining: candidates.length - 1 },
            'candidate release failed; trying next'
          );
        }
      }
      if (!s) {
        if (lastErr) throw lastErr;
        throw new HttpError('All matching releases are blocklisted as unplayable', 422);
      }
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
    const status = err instanceof HttpError ? err.status : 500;
    logger.warn({ err, status }, 'request failed');
    if (!res.headersSent) return void json(res, status, { error: (err as Error).message });
    res.end();
  }
});

setInterval(() => { for (const [k, s] of sessions) if (Date.now() - s.last > 60 * 60_000) dropSession(k); }, 5 * 60_000).unref();
setInterval(() => maybeSnapshot(true), 30_000).unref();

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    logger.info({ sig }, 'shutting down');
    snapshotStats();
    statsStore.close();
    nuvioEngine?.stop();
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
