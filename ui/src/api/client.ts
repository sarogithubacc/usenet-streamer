export interface SessionInfo {
  hash: string;
  filename: string;
  size: number;
  cachedLayout?: boolean;
  url: string;
  /** Live in this process, or restored from persisted history. */
  live?: boolean;
}

export interface LiveTiles {
  activeStreams: number;
  currentBytesPerSec: number;
  peakBytesPerSec: number;
  articlesLastMinute: number;
  errorsLastMinute: number;
  bytesLastMinute: number;
}

export interface LiveStream {
  id: string;
  nzbHash: string;
  filename?: string;
  size: number;
  start: number;
  bytesServed: number;
  bytesPerSec: number;
  openedAt: number;
}

export interface ProviderStat {
  providerId: string;
  /** Human-readable provider name from Setup (falls back to the id). */
  name?: string;
  isBackup?: boolean;
  segmentsFetched: number;
  bytesDownloaded: number;
  missingSegments: number;
  undecodableSegments: number;
  connectionErrors: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  successRate: number;
  bytesPerSec: number;
  inFlight: number;
}

export interface Stats {
  tiles: LiveTiles;
  streams: LiveStream[];
  providers: ProviderStat[];
  sessions: SessionInfo[];
  cache: CacheStats;
  pool: PoolStats;
  totals: LifetimeTotals;
  system: SystemStats;
  version: VersionInfo;
  bandwidth: BandwidthSummary;
  recentLogs: RecentLog[];
  providersConfigured: boolean;
}

export interface CacheStats {
  hits: number;
  misses: number;
  hitRate: number;
  diskBytes: number;
  diskCount: number;
  diskHits: number;
  arenaBytes?: number;
  arenaEntries?: number;
  arenaPinned?: number;
  arenaEvictions?: number;
  /** Logical lookups: arena hits + disk hits + misses (not delivery pins). */
  arenaHits?: number;
}

export interface PoolStats {
  providerCount: number;
  globalDownloadsInUse: number;
  globalDownloadMax: number;
  globalDownloadsOnWire: number;
  globalDownloadsWaiting: number;
}

export interface LifetimeTotals {
  bytesDownloaded: number;
  bytesServed: number;
  streamsOpened: number;
  articles: number;
  errors: number;
  startedAt: number;
}

export interface BandwidthWindow {
  downloaded: number;
  served: number;
}

export interface BandwidthSummary {
  day: string;
  today: BandwidthWindow;
  last7: BandwidthWindow;
  last30: BandwidthWindow;
  month: BandwidthWindow;
  monthStart: string;
  trackedSince: string | null;
  cacheLast30: { hits: number; misses: number; hitRate: number };
}

export interface RecentLog {
  seq: number;
  at: number;
  /** Curated success/info events sit next to warnings and errors. */
  level: 'info' | 'warn' | 'error';
  module: string;
  msg: string;
}

export type ActivityRange = '24h' | '10d';

export interface ActivityResponse {
  range: ActivityRange;
  since: number;
  counts: Record<ActivityRange, number>;
  entries: RecentLog[];
  /** True when the newest entries exceed the per-range response cap. */
  truncated: boolean;
  /** The dashboard view was cleared; older rows are still retained server-side. */
  hidden: boolean;
}

export interface SystemStats {
  cpu: {
    systemPercent: number;
    processPercent: number;
    cores: number;
    load1: number;
    load5: number;
    load15: number;
  };
  memory: { total: number; free: number; used: number };
  process: {
    rss: number;
    heapUsed: number;
    heapTotal: number;
    uptimeSec: number;
    pid: number;
  };
}

export interface VersionInfo {
  app: string;
  node: string;
  platform: string;
  arch: string;
}

export interface Provider {
  id: string;
  name: string;
  host: string;
  port: number;
  tls: boolean;
  username?: string;
  password?: string;
  maxConnections: number;
  isBackup: boolean;
  hasPassword?: boolean;
}

export interface Indexer {
  id: string;
  name: string;
  url: string;
  apiKey: string;
  hasKey?: boolean;
}

export interface Config {
  addon: string;
  providers: Provider[];
  indexers: Indexer[];
  settings: { maxSizeGB: number; maxResults: number };
}

const KEY_STORAGE = 'usenet-streamer-key';

export function currentKey(): string | null {
  const fromQuery = new URLSearchParams(window.location.search).get('key');
  if (fromQuery) {
    try { window.localStorage.setItem(KEY_STORAGE, fromQuery); } catch { /* ignore */ }
    return fromQuery;
  }
  const parts = window.location.pathname.split('/').filter(Boolean);
  // Served at /<KEY>/app: key is the path segment before "app".
  const appIdx = parts.indexOf('app');
  if (appIdx > 0) {
    try { window.localStorage.setItem(KEY_STORAGE, parts[appIdx - 1]); } catch { /* ignore */ }
    return decodeURIComponent(parts[appIdx - 1]);
  }
  // Served at /<KEY>/ : key is the first path segment (not an app route).
  const first = parts[0];
  if (first && first !== 'app' && first !== 'index.html') {
    try { window.localStorage.setItem(KEY_STORAGE, first); } catch { /* ignore */ }
    return decodeURIComponent(first);
  }
  try { return window.localStorage.getItem(KEY_STORAGE); } catch { return null; }
}

export function withKey(path: string): string {
  const k = currentKey();
  if (!k) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}key=${encodeURIComponent(k)}`;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(withKey(path), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error || `Request failed (${r.status})`);
  return data as T;
}

export const apiClient = {
  stats: () => api<Stats>('/api/stats'),
  activity: (range: ActivityRange) => api<ActivityResponse>(`/api/activity?range=${range}`),
  hideActivity: () =>
    api<{ hidden: boolean; hiddenBefore: number }>('/api/activity/hide', { method: 'POST' }),
  unhideActivity: () => api<{ hidden: boolean }>('/api/activity/unhide', { method: 'POST' }),
  config: () => api<Config>('/api/config'),
  test: (kind: string, id: string) =>
    api<{ ok: boolean; message: string }>('/api/test', {
      method: 'POST',
      body: JSON.stringify({ kind, id }),
    }),
  save: (kind: string, item: Record<string, unknown>) =>
    api<Config>('/api/save', { method: 'POST', body: JSON.stringify({ kind, item }) }),
  delete: (kind: string, id: string) =>
    api<Config>('/api/delete', { method: 'POST', body: JSON.stringify({ kind, id }) }),
};
