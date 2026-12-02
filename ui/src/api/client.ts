export interface SessionInfo {
  hash: string;
  filename: string;
  size: number;
  cachedLayout?: boolean;
  url: string;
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
}

export interface SearchHit {
  title: string;
  size: number;
  indexer: string;
  age?: number;
  nzb: string;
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
}

export interface Indexer {
  id: string;
  name: string;
  url: string;
  apiKey: string;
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
  // Served at /<KEY>/app: key is the path segment before "app".
  const parts = window.location.pathname.split('/').filter(Boolean);
  const appIdx = parts.indexOf('app');
  if (appIdx > 0) {
    try { window.localStorage.setItem(KEY_STORAGE, parts[appIdx - 1]); } catch { /* ignore */ }
    return decodeURIComponent(parts[appIdx - 1]);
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
  sessions: () => api<SessionInfo[]>('/api/sessions'),
  search: (q: string) => api<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`),
  add: (nzb: string) => api<SessionInfo>(`/api/add?nzb=${encodeURIComponent(nzb)}`),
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
