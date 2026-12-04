/**
 * Small in-memory ring of recent warnings/errors for the dashboard. Kept
 * intentionally message-only (never arbitrary log objects) so credentials or
 * indexer URLs cannot leak into the UI, and benign player aborts are ignored.
 */
export interface RecentLogEntry {
  seq: number;
  at: number;
  level: 'warn' | 'error';
  module: string;
  msg: string;
}

const MAX = 50;
const entries: RecentLogEntry[] = [];
let seq = 0;

const SECRET = /\b(key|api[_-]?key|password|passwd|token)=([^&\s]+)/gi;
const MAX_MSG = 300;

function scrub(msg: string): string {
  return msg.replace(SECRET, '$1=***').slice(0, MAX_MSG);
}

function isNoise(msg: string, detail: string): boolean {
  // Players abort Range requests constantly during normal seeking/teardown.
  return /operation was aborted|aborted/i.test(`${msg} ${detail}`) && /read stream|abort/i.test(msg);
}

export function recordRecentLog(
  level: 'warn' | 'error',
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

/** Newest-first warnings/errors, optionally filtered by level. */
export function recentLogs(
  limit = 8,
  levels: Array<'warn' | 'error'> = ['warn', 'error']
): RecentLogEntry[] {
  const allow = new Set(levels);
  const out: RecentLogEntry[] = [];
  for (let i = entries.length - 1; i >= 0 && out.length < limit; i--) {
    if (allow.has(entries[i].level)) out.push(entries[i]);
  }
  return out;
}
