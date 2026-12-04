// Daily rollup accuracy: increments, counter-reset baselines, and the
// 30-day vs 31-day calendar-month window.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StatsStore } from '../dist/stats-store.js';

const dir = fs.mkdtempSync('/tmp/ms-stats-');
let fails = 0;
const check = (name, ok) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (!ok) fails++;
};
const counters = (n) => ({
  bytesDownloaded: n,
  bytesServed: n / 2,
  streamsOpened: 1,
  articles: 1,
  errors: 0,
  cacheHits: n / 10,
  cacheMisses: 0,
});

try {
  // 1) Incremental snapshots and a counter reset start a fresh baseline.
  const a = new StatsStore(path.join(dir, 'a.db'));
  a.record(counters(1000));
  check('first snapshot records today', a.bandwidth().today.downloaded === 1000);
  a.record(counters(1500));
  check('second snapshot adds only the delta', a.bandwidth().today.downloaded === 1500);
  a.record(counters(200));
  check('counter reset adds the new baseline instead of going negative', a.bandwidth().today.downloaded === 1700);
  a.close();

  // 2) A 31-day month must include day 1, while 30d/7d must not.
  const file = path.join(dir, 'b.db');
  const b = new StatsStore(file);
  const db = new DatabaseSync(file);
  db.prepare(
    `INSERT INTO daily_stats
       (day, bytes_downloaded, bytes_served, streams_opened, articles, errors, cache_hits, cache_misses)
     VALUES (?, ?, ?, 0, 0, 0, ?, ?)`
  ).run('2026-12-01', 100, 10, 1, 1);
  db.prepare(
    `INSERT INTO daily_stats
       (day, bytes_downloaded, bytes_served, streams_opened, articles, errors, cache_hits, cache_misses)
     VALUES (?, ?, ?, 0, 0, 0, ?, ?)`
  ).run('2026-12-31', 200, 20, 3, 1);
  db.close();
  const s = b.bandwidth(new Date(2026, 11, 31, 12, 0, 0));
  check('month includes day 1 of a 31-day month', s.month.downloaded === 300 && s.month.served === 30);
  check('last 30 days excludes the 31st day back', s.last30.downloaded === 200);
  check('last 7 days excludes day 1', s.last7.downloaded === 200);
  check('today only counts today', s.today.downloaded === 200);
  check('trackedSince is the earliest recorded day', s.trackedSince === '2026-12-01');
  check('30-day cache hit rate uses only the 30-day window', s.cacheLast30.hits === 3 && s.cacheLast30.misses === 1);
  b.close();
} catch (err) {
  console.error('FAIL', err instanceof Error ? err.message : String(err));
  fails++;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
