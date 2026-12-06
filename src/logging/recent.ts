/**
 * Small in-memory ring of recent activity for the dashboard. Entries are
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

const MAX = 100;
const entries: RecentLogEntry[] = [];
let seq = 0;

const SECRET = /\b(key|api[_-]?key|password|passwd|token)=([^&\s]+)/gi;
const URL_WITH_QUERY = /\bhttps?:\/\/[^\s]+/gi;
const MAX_MSG = 240;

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

export function recordRecentLog(
  level: RecentLevel,
  module: string,
  msg: string,
  detail = ''
): void {
  if (!msg || isNoise(msg, detail)) return;
  entries.push({
    seq: ++seq,
    at: Date.now(),
    level,
    module,
    msg: scrub(msg),
  });
  if (entries.length > MAX) entries.splice(0, entries.length - MAX);
}

/** Curated user-facing event (download, lookup, playback, provider test). */
export function recordActivity(
  module: string,
  msg: string,
  level: RecentLevel = 'info'
): void {
  recordRecentLog(level, module, msg);
}

/** Newest-first activity, optionally filtered by level. */
export function recentLogs(
  limit = 12,
  levels: RecentLevel[] = ['info', 'warn', 'error']
): RecentLogEntry[] {
  const allow = new Set(levels);
  const out: RecentLogEntry[] = [];
  for (let i = entries.length - 1; i >= 0 && out.length < limit; i--) {
    if (allow.has(entries[i].level)) out.push(entries[i]);
  }
  return out;
}
