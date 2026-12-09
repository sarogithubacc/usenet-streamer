import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDir } from './config.js';
import { createLogger } from './logging/logger.js';

/**
 * Small, crash-safe on-disk state store for playback:
 *
 * - archive layouts, so a replay skips archive header parsing entirely
 * - confirmed hole maps, so a replay pads known damage without failover
 * - a dead-release blocklist keyed by the (secret-bearing) NZB URL hash, so
 *   failed releases are not offered again
 *
 * Everything is best-effort: a missing/corrupt file degrades to "no state",
 * never to a playback failure.
 */
const logger = createLogger('release-store');
const baseDir = process.env.CACHE_DIR ?? path.join(dataDir, 'cache');
const stateDir = path.join(baseDir, 'state');
const plansDir = path.join(stateDir, 'plans');
const holesDir = path.join(stateDir, 'holes');
const blockedDir = path.join(stateDir, 'blocked');

const hashKey = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(tmp, JSON.stringify(value));
    await fs.promises.rename(tmp, file);
  } catch (err) {
    logger.debug({ err, file }, 'state write failed');
    void fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
}

// ---- archive layouts ------------------------------------------------------

export interface ArchivePlanRecord {
  /** Inner file path (the open selector). */
  innerPath: string;
  /** Display filename (may be de-obfuscated). */
  filename: string;
  /** Hash of the archive password the layout was parsed with. */
  passwordHash: string;
  /** Serialized ArchiveStreamLayout. */
  layout: unknown;
  /**
   * Persisted zero-filled `[start, end)` runs in the target inner file's
   * logical byte space. The layout is deterministic, so a replay can pre-pad
   * confirmed damage without provider failover.
   */
  holes?: number[][];
  savedAt: number;
}

const planMemory = new Map<string, ArchivePlanRecord | null>();

export async function loadArchivePlan(
  hash: string
): Promise<ArchivePlanRecord | undefined> {
  if (planMemory.has(hash)) return planMemory.get(hash) ?? undefined;
  const rec = await readJson<ArchivePlanRecord>(
    path.join(plansDir, `${hash}.json`)
  );
  planMemory.set(hash, rec ?? null);
  return rec;
}

export async function saveArchivePlan(
  hash: string,
  rec: ArchivePlanRecord
): Promise<void> {
  planMemory.set(hash, rec);
  await writeJson(path.join(plansDir, `${hash}.json`), rec);
}

export async function deleteArchivePlan(hash: string): Promise<void> {
  planMemory.delete(hash);
  await fs.promises
    .rm(path.join(plansDir, `${hash}.json`), { force: true })
    .catch(() => {});
}

// ---- hole maps ------------------------------------------------------------

type HoleRows = Record<string, number[][]>;
interface HoleFile {
  rows: HoleRows;
  loaded: boolean;
}
const holeMemory = new Map<string, HoleFile>();
const holeTimers = new Map<string, NodeJS.Timeout>();

function holeEntry(hash: string): HoleFile {
  let e = holeMemory.get(hash);
  if (!e) {
    e = { rows: {}, loaded: false };
    holeMemory.set(hash, e);
  }
  return e;
}

/** Persisted `[start, count]` runs for one target (file index/path). */
export async function loadHoles(
  hash: string,
  target: string
): Promise<number[][]> {
  const e = holeEntry(hash);
  if (!e.loaded) {
    e.loaded = true;
    const rec = await readJson<HoleRows>(path.join(holesDir, `${hash}.json`));
    if (rec) e.rows = rec;
  }
  const rows = e.rows[target];
  return Array.isArray(rows) ? rows : [];
}

/** Debounced full-map write; onHole is synchronous, disk I/O is not. */
export function queueHoleSave(
  hash: string,
  target: string,
  runs: Array<{ file: number; start: number; count: number }>
): void {
  const e = holeEntry(hash);
  e.rows[target] = runs.map((r) => [r.file, r.start, r.count]);
  if (holeTimers.has(hash)) return;
  const timer = setTimeout(() => {
    holeTimers.delete(hash);
    void writeJson(path.join(holesDir, `${hash}.json`), e.rows);
  }, 1_000);
  timer.unref?.();
  holeTimers.set(hash, timer);
}

// ---- dead-release blocklist ----------------------------------------------

const BLOCK_TTL_MS = 7 * 24 * 60 * 60_000;
interface BlockRecord {
  reason: string;
  at: number;
  expires: number;
}
const blockedMemory = new Map<string, BlockRecord>();
let blockedLoaded = false;

function ensureBlockedLoaded(): void {
  if (blockedLoaded) return;
  blockedLoaded = true;
  try {
    for (const name of fs.readdirSync(blockedDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(
          fs.readFileSync(path.join(blockedDir, name), 'utf8')
        ) as BlockRecord;
        if (rec && rec.expires > Date.now()) {
          blockedMemory.set(name.slice(0, -5), rec);
        }
      } catch {
        // ignore a corrupt row
      }
    }
  } catch {
    // no blocklist yet
  }
}

export function isBlockedUrl(nzbUrl: string): boolean {
  if (!nzbUrl) return false;
  ensureBlockedLoaded();
  const key = hashKey(nzbUrl);
  const rec = blockedMemory.get(key);
  if (!rec) return false;
  if (rec.expires <= Date.now()) {
    blockedMemory.delete(key);
    return false;
  }
  return true;
}

/** Remember a release that is definitively unplayable (not a transient error). */
export function markBlockedUrl(nzbUrl: string, reason: string): void {
  if (!nzbUrl) return;
  ensureBlockedLoaded();
  const key = hashKey(nzbUrl);
  const rec: BlockRecord = {
    reason: reason.slice(0, 300),
    at: Date.now(),
    expires: Date.now() + BLOCK_TTL_MS,
  };
  blockedMemory.set(key, rec);
  logger.warn({ reason: rec.reason }, 'release blocklisted');
  void writeJson(path.join(blockedDir, `${key}.json`), rec);
}

export function clearBlocklist(): number {
  ensureBlockedLoaded();
  const n = blockedMemory.size;
  blockedMemory.clear();
  try {
    for (const name of fs.readdirSync(blockedDir)) {
      if (name.endsWith('.json')) fs.rmSync(path.join(blockedDir, name), { force: true });
    }
  } catch {
    // nothing to clear
  }
  return n;
}

// ---- release pre-check verdicts ------------------------------------------

/**
 * Availability verdicts from the listing-time STAT sample, keyed by NZB URL.
 * `dead` is trusted longest, `ok` moderately, and `unknown` only briefly so a
 * transient provider outage is retried without hammering it on every listing.
 */
export interface PrecheckRecord {
  verdict: 'ok' | 'dead' | 'unknown';
  checked: number;
  present: number;
  absent: number;
  at: number;
  expires: number;
}

const precheckDir = path.join(stateDir, 'precheck');
const PRECHECK_TTL = {
  ok: 6 * 60 * 60_000,
  dead: 12 * 60 * 60_000,
  unknown: 10 * 60_000,
} as const;
const precheckMemory = new Map<string, PrecheckRecord>();
let precheckLoaded = false;

function ensurePrecheckLoaded(): void {
  if (precheckLoaded) return;
  precheckLoaded = true;
  try {
    for (const name of fs.readdirSync(precheckDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(
          fs.readFileSync(path.join(precheckDir, name), 'utf8')
        ) as PrecheckRecord;
        if (rec && rec.expires > Date.now()) {
          precheckMemory.set(name.slice(0, -5), rec);
        }
      } catch {
        // ignore a corrupt row
      }
    }
  } catch {
    // no verdicts yet
  }
}

export function getPrecheck(nzbUrl: string): PrecheckRecord | undefined {
  if (!nzbUrl) return undefined;
  ensurePrecheckLoaded();
  const key = hashKey(nzbUrl);
  const rec = precheckMemory.get(key);
  if (!rec) return undefined;
  if (rec.expires <= Date.now()) {
    precheckMemory.delete(key);
    return undefined;
  }
  return rec;
}

export function setPrecheck(
  nzbUrl: string,
  result: { verdict: PrecheckRecord['verdict']; checked: number; present: number; absent: number }
): PrecheckRecord {
  const key = hashKey(nzbUrl);
  const at = Date.now();
  const rec: PrecheckRecord = { ...result, at, expires: at + PRECHECK_TTL[result.verdict] };
  precheckMemory.set(key, rec);
  void writeJson(path.join(precheckDir, `${key}.json`), rec);
  return rec;
}

/** Drop every cached verdict (used by the Setup "clear blocklist" action). */
export function clearPrechecks(): number {
  ensurePrecheckLoaded();
  const n = precheckMemory.size;
  precheckMemory.clear();
  try {
    for (const name of fs.readdirSync(precheckDir)) {
      if (name.endsWith('.json')) fs.rmSync(path.join(precheckDir, name), { force: true });
    }
  } catch {
    // nothing to clear
  }
  return n;
}
