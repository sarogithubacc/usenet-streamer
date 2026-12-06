import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Cumulative counters snapshotted from a StatsAccumulator. */
export interface StatsCounters {
  bytesDownloaded: number;
  bytesServed: number;
  streamsOpened: number;
  articles: number;
  errors: number;
  cacheHits: number;
  cacheMisses: number;
}

export interface BandwidthWindow {
  downloaded: number;
  served: number;
}

export interface BandwidthSummary {
  /** Local day key, e.g. 2026-12-03. */
  day: string;
  today: BandwidthWindow;
  last7: BandwidthWindow;
  last30: BandwidthWindow;
  month: BandwidthWindow;
  /** First day of the current calendar month (local). */
  monthStart: string;
  /** First day with recorded traffic, or null before the first snapshot. */
  trackedSince: string | null;
  cacheLast30: { hits: number; misses: number; hitRate: number };
}

export interface StoredSession {
  hash: string;
  filename: string;
  size: number;
  cachedLayout: boolean;
  lastAt: number;
}

export interface StoredActivity {
  seq: number;
  at: number;
  level: 'info' | 'warn' | 'error';
  module: string;
  msg: string;
}

interface DailyRow {
  day: string;
  bytes_downloaded: number;
  bytes_served: number;
  cache_hits: number;
  cache_misses: number;
}

interface SessionRow {
  hash: string;
  filename: string;
  size: number;
  cached_layout: number;
  last_at: number;
}

const DAY_MS = 86_400_000;
const SESSION_RETENTION_DAYS = 30;
/** Match the dashboard's longest activity filter. */
const ACTIVITY_RETENTION_DAYS = 10;
/** Safety cap for pathological warning storms; the UI only reads the newest. */
const ACTIVITY_MAX_ROWS = 10_000;

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function dayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Tiny SQLite-backed store for daily traffic/cache rollups and recent sessions.
 * Deliberately best-effort: a read-only or missing data volume must never stop
 * streaming, so every failure degrades to an empty dashboard history.
 */
export class StatsStore {
  private db: DatabaseSync | null = null;
  private last: StatsCounters | null = null;
  private closed = false;
  private activityWrites = 0;
  private lastActivityPrune = 0;

  constructor(file: string) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const db = new DatabaseSync(file);
      this.harden(file);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
      db.exec('PRAGMA busy_timeout = 2000');
      db.exec(`
        CREATE TABLE IF NOT EXISTS daily_stats (
          day TEXT PRIMARY KEY,
          bytes_downloaded INTEGER NOT NULL DEFAULT 0,
          bytes_served INTEGER NOT NULL DEFAULT 0,
          streams_opened INTEGER NOT NULL DEFAULT 0,
          articles INTEGER NOT NULL DEFAULT 0,
          errors INTEGER NOT NULL DEFAULT 0,
          cache_hits INTEGER NOT NULL DEFAULT 0,
          cache_misses INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS recent_sessions (
          hash TEXT PRIMARY KEY,
          filename TEXT NOT NULL,
          size INTEGER NOT NULL DEFAULT 0,
          cached_layout INTEGER NOT NULL DEFAULT 0,
          last_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS recent_sessions_last_at
          ON recent_sessions(last_at DESC);
        CREATE TABLE IF NOT EXISTS activity (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          level TEXT NOT NULL,
          module TEXT NOT NULL,
          msg TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS activity_at
          ON activity(at DESC);
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      // Older builds stored the source NZB URL here, which may embed an
      // indexer API key. It is display-unused now; drop it when supported.
      try { db.exec('ALTER TABLE recent_sessions DROP COLUMN nzb_url'); } catch { /* already gone */ }
      // WAL sidecars are created by the writes above; lock those down too.
      this.harden(file);
      this.db = db;
      this.pruneSessions();
      this.pruneActivity();
    } catch (err) {
      console.warn(`[warn] stats-store: disabled (${(err as Error).message})`);
      this.db = null;
    }
  }

  /** Keep the DB and its WAL sidecars owner-only, like config.json. */
  private harden(file: string): void {
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      try { fs.chmodSync(f, 0o600); } catch { /* sidecars appear lazily */ }
    }
  }

  /**
   * Fold the delta since the previous snapshot into today's row. Detects a
   * counter reset (pool rebuild / restart) and starts a fresh baseline instead
   * of writing a negative delta.
   */
  record(c: StatsCounters): void {
    if (!this.db) return;
    const prev = this.last;
    const reset =
      !prev ||
      c.bytesDownloaded < prev.bytesDownloaded ||
      c.bytesServed < prev.bytesServed ||
      c.streamsOpened < prev.streamsOpened ||
      c.cacheHits < prev.cacheHits ||
      c.cacheMisses < prev.cacheMisses;
    const base = reset
      ? { bytesDownloaded: 0, bytesServed: 0, streamsOpened: 0, articles: 0, errors: 0, cacheHits: 0, cacheMisses: 0 }
      : prev;
    const d = {
      bytesDownloaded: Math.max(0, c.bytesDownloaded - base.bytesDownloaded),
      bytesServed: Math.max(0, c.bytesServed - base.bytesServed),
      streamsOpened: Math.max(0, c.streamsOpened - base.streamsOpened),
      articles: Math.max(0, c.articles - base.articles),
      errors: Math.max(0, c.errors - base.errors),
      cacheHits: Math.max(0, c.cacheHits - base.cacheHits),
      cacheMisses: Math.max(0, c.cacheMisses - base.cacheMisses),
    };
    this.last = c;
    if (
      !d.bytesDownloaded &&
      !d.bytesServed &&
      !d.streamsOpened &&
      !d.articles &&
      !d.errors &&
      !d.cacheHits &&
      !d.cacheMisses
    ) {
      return;
    }
    try {
      this.db
        .prepare(
          `INSERT INTO daily_stats
             (day, bytes_downloaded, bytes_served, streams_opened, articles, errors, cache_hits, cache_misses)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(day) DO UPDATE SET
             bytes_downloaded = bytes_downloaded + excluded.bytes_downloaded,
             bytes_served = bytes_served + excluded.bytes_served,
             streams_opened = streams_opened + excluded.streams_opened,
             articles = articles + excluded.articles,
             errors = errors + excluded.errors,
             cache_hits = cache_hits + excluded.cache_hits,
             cache_misses = cache_misses + excluded.cache_misses`
        )
        .run(
          dayKey(new Date()),
          d.bytesDownloaded,
          d.bytesServed,
          d.streamsOpened,
          d.articles,
          d.errors,
          d.cacheHits,
          d.cacheMisses
        );
    } catch {
      // Keep streaming even if the data volume is full/unwritable.
    }
  }

  /** Today / 7-day / 30-day / calendar-month totals for the bandwidth card. */
  bandwidth(now = new Date()): BandwidthSummary {
    const todayKey = dayKey(now);
    const start30 = dayKey(new Date(startOfDay(now).getTime() - 29 * DAY_MS));
    const start7 = dayKey(new Date(startOfDay(now).getTime() - 6 * DAY_MS));
    const monthStart = dayKey(new Date(now.getFullYear(), now.getMonth(), 1));
    // A 31-day month reaches one day further back than the 30-day window.
    const queryStart = monthStart < start30 ? monthStart : start30;
    const empty = (): BandwidthWindow => ({ downloaded: 0, served: 0 });
    const out: BandwidthSummary = {
      day: todayKey,
      today: empty(),
      last7: empty(),
      last30: empty(),
      month: empty(),
      monthStart,
      trackedSince: null,
      cacheLast30: { hits: 0, misses: 0, hitRate: 0 },
    };
    if (!this.db) return out;
    try {
      const rows = this.db
        .prepare(
          `SELECT day, bytes_downloaded, bytes_served, cache_hits, cache_misses
           FROM daily_stats WHERE day >= ? ORDER BY day`
        )
        .all(queryStart) as unknown as DailyRow[];
      for (const r of rows) {
        if (r.day === todayKey) {
          out.today.downloaded += r.bytes_downloaded;
          out.today.served += r.bytes_served;
        }
        if (r.day >= start7) {
          out.last7.downloaded += r.bytes_downloaded;
          out.last7.served += r.bytes_served;
        }
        if (r.day >= start30) {
          out.last30.downloaded += r.bytes_downloaded;
          out.last30.served += r.bytes_served;
          out.cacheLast30.hits += r.cache_hits;
          out.cacheLast30.misses += r.cache_misses;
        }
        if (r.day >= monthStart) {
          out.month.downloaded += r.bytes_downloaded;
          out.month.served += r.bytes_served;
        }
      }
      const q = out.cacheLast30.hits + out.cacheLast30.misses;
      out.cacheLast30.hitRate = q > 0 ? out.cacheLast30.hits / q : 0;
      const first = this.db
        .prepare('SELECT MIN(day) AS first FROM daily_stats')
        .get() as unknown as { first: string | null } | undefined;
      out.trackedSince = first?.first ?? null;
    } catch {
      // Fall through with zeros.
    }
    return out;
  }

  /** Remember a played release so "Recent" survives restarts and seeks. */
  rememberSession(s: {
    hash: string;
    filename: string;
    size: number;
    cachedLayout?: boolean;
    last: number;
  }): void {
    if (!this.db) return;
    try {
      this.db
        .prepare(
          `INSERT INTO recent_sessions (hash, filename, size, cached_layout, last_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(hash) DO UPDATE SET
             filename = excluded.filename,
             size = excluded.size,
             cached_layout = excluded.cached_layout,
             last_at = MAX(recent_sessions.last_at, excluded.last_at)`
        )
        .run(s.hash, s.filename, s.size, s.cachedLayout ? 1 : 0, s.last);
    } catch {
      // Cosmetic history only.
    }
  }

  /** Newest-first persisted sessions. */
  recentSessions(limit = 30): StoredSession[] {
    if (!this.db) return [];
    try {
      const rows = this.db
        .prepare(
          `SELECT hash, filename, size, cached_layout, last_at
           FROM recent_sessions ORDER BY last_at DESC LIMIT ?`
        )
        .all(limit) as unknown as SessionRow[];
      return rows.map((r) => ({
        hash: r.hash,
        filename: r.filename,
        size: r.size,
        cachedLayout: r.cached_layout === 1,
        lastAt: r.last_at,
      }));
    } catch {
      return [];
    }
  }

  /** Drop sessions older than the retention window (boot-time housekeeping). */
  pruneSessions(maxAgeDays = SESSION_RETENTION_DAYS): void {
    if (!this.db) return;
    try {
      this.db
        .prepare('DELETE FROM recent_sessions WHERE last_at < ?')
        .run(Date.now() - maxAgeDays * DAY_MS);
    } catch {
      // ignore
    }
  }

  /** Persist one already-scrubbed dashboard activity row. */
  appendActivity(e: { at: number; level: string; module: string; msg: string }): void {
    if (!this.db) return;
    try {
      this.db
        .prepare('INSERT INTO activity (at, level, module, msg) VALUES (?, ?, ?, ?)')
        .run(e.at, e.level, e.module, e.msg);
      this.activityWrites++;
      // Pruning is cheap with the at index but not needed on every entry.
      if (this.activityWrites % 100 === 0 || Date.now() - this.lastActivityPrune > 3_600_000) {
        this.lastActivityPrune = Date.now();
        this.pruneActivity();
      }
    } catch {
      // Cosmetic history only.
    }
  }

  /** Newest-first persisted activity at or after `since`. */
  activity(since: number, limit = 1000): StoredActivity[] {
    if (!this.db) return [];
    try {
      const rows = this.db
        .prepare(
          `SELECT seq, at, level, module, msg
           FROM activity WHERE at >= ? ORDER BY at DESC, seq DESC LIMIT ?`
        )
        .all(since, Math.min(5000, Math.max(1, Math.floor(limit)))) as unknown as StoredActivity[];
      return rows.map((r) => ({
        seq: Number(r.seq),
        at: Number(r.at),
        level: r.level === 'warn' || r.level === 'error' ? r.level : 'info',
        module: String(r.module),
        msg: String(r.msg),
      }));
    } catch {
      return [];
    }
  }

  /** Count retained activity at or after `since`. */
  activityCount(since: number): number {
    if (!this.db) return 0;
    try {
      const row = this.db
        .prepare('SELECT COUNT(*) AS n FROM activity WHERE at >= ?')
        .get(since) as unknown as { n: number } | undefined;
      return Number(row?.n ?? 0);
    } catch {
      return 0;
    }
  }

  /** Persisted "hide older than this" marker; rows stay for debugging. */
  activityHiddenBefore(): number {
    if (!this.db) return 0;
    try {
      const row = this.db
        .prepare('SELECT value FROM settings WHERE key = ?')
        .get('activity_hidden_before') as unknown as { value: string } | undefined;
      const at = Number(row?.value ?? 0);
      return Number.isFinite(at) && at > 0 ? at : 0;
    } catch {
      return 0;
    }
  }

  /** Hide dashboard history up to `before` without deleting any rows. */
  hideActivity(before = Date.now()): void {
    if (!this.db) return;
    try {
      this.db
        .prepare(
          `INSERT INTO settings (key, value) VALUES ('activity_hidden_before', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        )
        .run(String(before));
    } catch {
      // Cosmetic view preference only.
    }
  }

  /** Restore the full dashboard history. */
  showActivity(): void {
    if (!this.db) return;
    try {
      this.db.prepare(`DELETE FROM settings WHERE key = 'activity_hidden_before'`).run();
    } catch {
      // ignore
    }
  }

  /**
   * Delete persisted activity outright. Not used by the dashboard's Clear
   * action (which only hides the view); keep for maintenance and tests.
   */
  clearActivity(): number {
    if (!this.db) return 0;
    try {
      const res = this.db.prepare('DELETE FROM activity').run();
      return Number(res.changes);
    } catch {
      return 0;
    }
  }

  /** Drop activity outside the dashboard's 10-day window, then cap the row count. */
  pruneActivity(maxAgeDays = ACTIVITY_RETENTION_DAYS): void {
    if (!this.db) return;
    try {
      this.db
        .prepare('DELETE FROM activity WHERE at < ?')
        .run(Date.now() - maxAgeDays * DAY_MS);
      this.db
        .prepare(
          `DELETE FROM activity WHERE seq NOT IN (
             SELECT seq FROM activity ORDER BY at DESC, seq DESC LIMIT ?
           )`
        )
        .run(ACTIVITY_MAX_ROWS);
    } catch {
      // ignore
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }
}
