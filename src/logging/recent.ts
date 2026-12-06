/**
 * Small in-memory ring of recent activity for the dashboard, mirrored to the
 * stats database so the 10-day view survives restarts. Entries are
 * intentionally message-only (never arbitrary log objects) so credentials or
 * indexer URLs cannot leak into the UI. Curated info events (NZB downloads,
 * sessions opened, lookups) sit next to warnings and errors. Benign player
 * aborts are ignored.
 */
export type RecentLevel = 'info' | 'warn' | 'error';

export interface RecentLogEntry {
  seq: number;
  at: number;
  level: RecentLevel;
  module: string;
  msg: string;
}

/** The dashboard's longest filter. Older rows are pruned from memory and disk. */
export const ACTIVITY_RETENTION_MS = 10 * 86_400_000;
/** Enough headroom for a busy 10 days without unbounded memory growth. */
const MAX = 5000;
const entries: RecentLogEntry[] = [];
let seq = 0;

const SECRET = /\b(key|api[_-]?key|password|passwd|token)=([^&\s]+)/gi;
const URL_WITH_QUERY = /\bhttps?:\/\/[^\s]+/gi;
const MAX_MSG = 240;

/** Optional durable mirror (StatsStore); memory still works without it. */
export interface ActivityStore {
  append(entry: Omit<RecentLogEntry, 'seq'>): void;
  clear(): number;
}
let store: ActivityStore | null = null;

function scrub(msg: string): string {
  return msg
    .replace(SECRET, '$1=***')
    .replace(URL_WITH_QUERY, (raw) => {
      // Keep only the origin: query strings may carry API keys.
      try { return new URL(raw).origin; } catch { return '[url]'; }
    })
    .slice(0, MAX_MSG);
}

function isNoise(msg: string, detail: string): boolean {
  // Players abort Range requests constantly during normal seeking/teardown.
  if (/operation was aborted|aborted/i.test(`${msg} ${detail}`) && /read stream|abort/i.test(msg)) return true;
  // Expected 4xx/5xx upstream failures already have a specific curated entry
  // (provider test, search, NZB download…); don't duplicate them with the
  // generic "request failed". Unknown internal errors now report 500 and stay.
  if (msg === 'request failed' && /"status":(4\d\d|50[23])/.test(detail)) return true;
  return false;
}

function trim(now = Date.now()): void {
  const oldest = now - ACTIVITY_RETENTION_MS;
  let drop = 0;
  while (drop < entries.length && entries[drop].at < oldest) drop++;
  if (entries.length - drop > MAX) drop = entries.length - MAX;
  if (drop) entries.splice(0, drop);
}

export function recordRecentLog(
  level: RecentLevel,
  module: string,
  msg: string,
  detail = ''
): void {
  if (!msg || isNoise(msg, detail)) return;
  const entry: RecentLogEntry = {
    seq: ++seq,
    at: Date.now(),
    level,
    module,
    msg: scrub(msg),
  };
  entries.push(entry);
  trim(entry.at);
  try {
    store?.append({ at: entry.at, level: entry.level, module: entry.module, msg: entry.msg });
  } catch {
    // A read-only data volume must never break streaming.
  }
}

/** Curated user-facing event (download, lookup, playback, provider test). */
export function recordActivity(
  module: string,
  msg: string,
  level: RecentLevel = 'info'
): void {
  recordRecentLog(level, module, msg);
}

/** Restore persisted activity at boot (oldest first) before serving requests. */
export function seedRecentLogs(rows: RecentLogEntry[]): void {
  if (!rows.length) return;
  for (const row of rows) entries.push({ ...row, msg: scrub(row.msg) });
  entries.sort((a, b) => a.at - b.at || a.seq - b.seq);
  trim();
  // Persisted row ids can overlap with entries logged during startup. Renumber
  // the merged list so React keys stay unique within this process.
  seq = 0;
  for (const entry of entries) entry.seq = ++seq;
}

/** Attach the durable mirror after the stats database is open. */
export function setActivityStore(next: ActivityStore | null): void {
  store = next;
}

/** Newest-first activity within the range, optionally filtered by level. */
export function recentLogs(
  limit = 12,
  levels: RecentLevel[] = ['info', 'warn', 'error'],
  since = 0
): RecentLogEntry[] {
  const allow = new Set(levels);
  const out: RecentLogEntry[] = [];
  for (let i = entries.length - 1; i >= 0 && out.length < limit; i--) {
    if (entries[i].at >= since && allow.has(entries[i].level)) out.push(entries[i]);
  }
  return out;
}

/** Number of retained entries at or after `since` (for filter badges). */
export function activityCount(since = 0): number {
  let n = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].at < since) break;
    n++;
  }
  return n;
}

/** Clear memory and the durable mirror; returns how many rows were removed. */
export function clearRecentLogs(): number {
  const count = entries.length;
  entries.length = 0;
  try {
    return Math.max(count, store?.clear() ?? 0);
  } catch {
    return count;
  }
}
