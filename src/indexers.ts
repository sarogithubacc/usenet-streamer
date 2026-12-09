import { XMLParser } from 'fast-xml-parser';
import type { Idx } from './config.js';

export interface Hit { title: string; size: number; indexer: string; age: number; nzb: string }
const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
const arr = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

async function nab(ix: Idx, params: Record<string, string>): Promise<Hit[]> {
  const base = ix.url.replace(/\/+$/, '');
  const u = new URL(base.endsWith('/api') ? base : base + '/api');
  for (const [k, v] of Object.entries({ apikey: ix.apiKey, ...params })) u.searchParams.set(k, v);
  const r = await fetch(u, { signal: AbortSignal.timeout(20_000) });
  const doc = xml.parse(await r.text());
  if (doc.error) throw new Error(`${ix.name}: ${doc.error['@_description'] ?? 'indexer error'}`);
  if (!r.ok) throw new Error(`${ix.name}: HTTP ${r.status}`);
  return arr<any>(doc.rss?.channel?.item).map((i) => {
    const attrs = arr<any>(i['newznab:attr']);
    const size = Number(i.enclosure?.['@_length'] ?? attrs.find((a) => a['@_name'] === 'size')?.['@_value'] ?? 0);
    const days = Math.max(0, (Date.now() - Date.parse(i.pubDate)) / 864e5) || 0;
    return { title: String(i.title), size, indexer: ix.name, age: Math.floor(days), nzb: String(i.enclosure?.['@_url'] ?? i.link) };
  }).filter((h) => h.nzb);
}

export interface SearchResult { hits: Hit[]; errors: string[] }

/** Like {@link searchAll}, but also reports why individual indexers failed. */
export async function searchAllDetailed(indexers: Idx[], params: Record<string, string>): Promise<SearchResult> {
  const res = await Promise.allSettled(indexers.map((ix) => nab(ix, params)));
  const errors = res.flatMap((r) =>
    r.status === 'rejected' ? [String((r.reason as Error)?.message ?? r.reason)] : []);
  const seen = new Set<string>();
  const hits = res.flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
    .filter((h) => { const k = h.title + h.size; return seen.has(k) ? false : (seen.add(k), true); });
  return { hits, errors };
}

export async function searchAll(indexers: Idx[], params: Record<string, string>): Promise<Hit[]> {
  return (await searchAllDetailed(indexers, params)).hits;
}
export async function testIndexer(ix: Idx): Promise<string> {
  const u = new URL(ix.url.replace(/\/+$/, '').replace(/\/api$/, '') + '/api');
  u.searchParams.set('t', 'caps'); u.searchParams.set('apikey', ix.apiKey);
  const r = await fetch(u, { signal: AbortSignal.timeout(15_000) });
  const doc = xml.parse(await r.text());
  if (doc.error) throw new Error(doc.error['@_description'] ?? 'rejected');
  if (!doc.caps) throw new Error(`Not a Newznab API (HTTP ${r.status})`);
  return 'Connected';
}

/** Stremio stream lookup: id is "tt123" (movie) or "tt123:season:episode" (series). */
export async function findStreams(indexers: Idx[], type: string, id: string): Promise<Hit[]> {
  const [imdb, s, e] = id.split(':');
  const cinemeta = (process.env.CINEMETA_URL ?? 'https://v3-cinemeta.strem.io').replace(/\/+$/, '');
  const m = await fetch(`${cinemeta}/meta/${type}/${imdb}.json`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.json()) as any;
  const name: string | undefined = m?.meta?.name;
  if (!name) return [];
  if (type === 'series') {
    const sx = String(s).padStart(2, '0'), ex = String(e).padStart(2, '0');
    const a = await searchAll(indexers, { t: 'tvsearch', q: name, season: s, ep: e });
    return a.length ? a : searchAll(indexers, { t: 'search', q: `${name} S${sx}E${ex}` });
  }
  const year = String(m.meta.year ?? m.meta.releaseInfo ?? '').slice(0, 4);
  const a = await searchAll(indexers, { t: 'movie', imdbid: imdb.replace('tt', '') });
  return a.length ? a : searchAll(indexers, { t: 'search', q: `${name} ${year}`.trim() });
}
export const resOf = (t: string) => /2160p|\b4k\b/i.test(t) ? 2160 : /1080p/i.test(t) ? 1080 : /720p/i.test(t) ? 720 : 0;
