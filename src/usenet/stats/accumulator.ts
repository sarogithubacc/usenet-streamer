import {
  CacheLookupStats,
  LifetimeTotals,
  LiveStreamInfo,
  LiveTiles,
  ProviderMetricDelta,
  ProviderStatsSnapshot,
  StatsEvent,
} from './types.js';

const MAX_LATENCY_SAMPLES = 10_000;

/** Seconds retained in the live ring buffer. */
const WINDOW_SEC = 60;
/** Trailing window used to compute the "current" download rate. */
const RATE_WINDOW_SEC = 5;

/** Counters since the last DB drain (zeroed on flush). */
interface DeltaCounters {
  articles: number;
  bytes: number;
  errors: number;
  missing: number;
  undecodable: number;
  sumDurationMs: number;
  /** Wall-clock busy ms (union of in-flight fetches), for avg throughput. */
  wallClockMs: number;
  /** Sum of sampled server response times; divide by ttfbSamples, not articles. */
  sumTtfbMs: number;
  ttfbSamples: number;
}

interface ProviderAccumulator {
  segmentsFetched: number;
  bytesDownloaded: number;
  missingSegments: number;
  undecodableSegments: number;
  connectionErrors: number;
  /** Retained server-response-time samples (avg + p95 for the live snapshot). */
  latencies: number[];
  /** Lifetime sample count, for the reservoir's overwrite cursor. */
  latencySamples: number;
  delta: DeltaCounters;
  /** In-flight article fetches on this provider (for union busy timing). */
  inFlight: number;
  /** Wall-clock start of the current busy interval (inFlight went 0→1). */
  busyStart: number | null;
  /** Accumulated wall-clock busy ms since the last drain. */
  busyMsDelta: number;
}

function emptyAccumulator(): ProviderAccumulator {
  return {
    segmentsFetched: 0,
    bytesDownloaded: 0,
    missingSegments: 0,
    undecodableSegments: 0,
    connectionErrors: 0,
    latencies: [],
    latencySamples: 0,
    delta: {
      articles: 0,
      bytes: 0,
      errors: 0,
      missing: 0,
      undecodable: 0,
      sumDurationMs: 0,
      wallClockMs: 0,
      sumTtfbMs: 0,
      ttfbSamples: 0,
    },
    inFlight: 0,
    busyStart: null,
    busyMsDelta: 0,
  };
}

/**
 * Process-global rolling meter over per-second buckets for the live tiles
 * (download rate, articles/errors/bytes in the last minute).
 */
class LiveMeter {
  private bytes = new Float64Array(WINDOW_SEC);
  private articles = new Float64Array(WINDOW_SEC);
  private errors = new Float64Array(WINDOW_SEC);
  private lastSec = Math.floor(Date.now() / 1000);
  private peakBytesPerSec = 0;

  private rotate(): void {
    const now = Math.floor(Date.now() / 1000);
    if (now === this.lastSec) return;
    const gap = Math.min(WINDOW_SEC, now - this.lastSec);
    for (let i = 1; i <= gap; i++) {
      const idx = (((this.lastSec + i) % WINDOW_SEC) + WINDOW_SEC) % WINDOW_SEC;
      this.bytes[idx] = 0;
      this.articles[idx] = 0;
      this.errors[idx] = 0;
    }
    this.lastSec = now;
  }

  record(d: { bytes?: number; articles?: number; errors?: number }): void {
    this.rotate();
    const idx = ((this.lastSec % WINDOW_SEC) + WINDOW_SEC) % WINDOW_SEC;
    if (d.bytes) {
      this.bytes[idx] += d.bytes;
      if (this.bytes[idx] > this.peakBytesPerSec) {
        this.peakBytesPerSec = this.bytes[idx];
      }
    }
    if (d.articles) this.articles[idx] += d.articles;
    if (d.errors) this.errors[idx] += d.errors;
  }

  private sum(arr: Float64Array, secs: number): number {
    let s = 0;
    for (let i = 0; i < secs; i++) {
      const idx = (((this.lastSec - i) % WINDOW_SEC) + WINDOW_SEC) % WINDOW_SEC;
      s += arr[idx];
    }
    return s;
  }

  tiles(): Omit<LiveTiles, 'activeStreams'> {
    this.rotate();
    return {
      currentBytesPerSec: Math.round(
        this.sum(this.bytes, RATE_WINDOW_SEC) / RATE_WINDOW_SEC
      ),
      peakBytesPerSec: Math.round(this.peakBytesPerSec),
      articlesLastMinute: this.sum(this.articles, WINDOW_SEC),
      errorsLastMinute: this.sum(this.errors, WINDOW_SEC),
      bytesLastMinute: this.sum(this.bytes, WINDOW_SEC),
    };
  }
}

/** Time constant (ms) for the per-stream download-rate EMA. */
const STREAM_RATE_TAU_MS = 3_000;

/** A tracked stream that exceeded the idle threshold (reaper input). */
export interface IdleStreamInfo {
  id: number;
  nzbHash: string;
  filename?: string;
  idleMs: number;
  bytesServed: number;
  openedAt: number;
}

/** One tracked in-flight read stream (live "Streams" view). */
interface LiveStreamRecord {
  id: number;
  nzbHash: string;
  filename?: string;
  size: number;
  start: number;
  bytesServed: number;
  openedAt: number;
  /** Last chunk timestamp, for EMA decay. */
  lastChunkAt: number;
  /** Smoothed download rate, bytes/second. */
  emaBytesPerSec: number;
  /** Bytes seen since the rate last advanced. */
  unratedBytes: number;
}

/**
 * In-memory per-provider stats accumulator. Live counters feed the dashboard;
 * a drainer (TaskManager job, service layer) periodically flushes aggregates to
 * the DB and may reset the deltas.
 */
export class StatsAccumulator {
  private providers = new Map<string, ProviderAccumulator>();
  private liveMeter = new LiveMeter();
  private active = 0;
  /** Per-stream registry for the live "Streams" view. */
  private streams = new Map<number, LiveStreamRecord>();
  private streamSeq = 0;
  /** Per-provider trailing-byte rate samples for the live dashboard. */
  private providerRate = new Map<string, { bytes: number; lastAt: number; bytesPerSec: number }>();
  /** Lifetime totals for the bandwidth card (reset on process restart). */
  private totalBytesDownloaded = 0;
  private totalBytesServed = 0;
  private totalStreamsOpened = 0;
  private totalArticles = 0;
  private totalErrors = 0;
  /** Logical cache lookups (one per segment attempt, not arena deliveries). */
  private cacheHits = 0;
  private cacheMisses = 0;
  private arenaHits = 0;
  private diskHits = 0;
  private readonly startedAt = Date.now();

  record(event: StatsEvent): void {
    const acc = this.get(event.providerId);
    switch (event.type) {
      case 'segment_fetched':
        acc.segmentsFetched++;
        acc.bytesDownloaded += event.bytes;
        acc.delta.articles++;
        acc.delta.bytes += event.bytes;
        acc.delta.sumDurationMs += event.durationMs;
        this.totalBytesDownloaded += event.bytes;
        this.totalArticles++;
        this.liveMeter.record({ bytes: event.bytes, articles: 1 });
        this.noteProviderRate(event.providerId, event.bytes);
        break;
      case 'latency_sample':
        acc.delta.sumTtfbMs += event.ttfbMs;
        acc.delta.ttfbSamples++;
        acc.latencySamples++;
        if (acc.latencies.length < MAX_LATENCY_SAMPLES) {
          acc.latencies.push(event.ttfbMs);
        } else {
          // Reservoir-style overwrite to keep a bounded recent window.
          acc.latencies[acc.latencySamples % MAX_LATENCY_SAMPLES] =
            event.ttfbMs;
        }
        break;
      case 'segment_missing':
        acc.missingSegments++;
        acc.delta.missing++;
        this.totalErrors++;
        this.liveMeter.record({ errors: 1 });
        break;
      case 'segment_undecodable':
        acc.undecodableSegments++;
        acc.delta.undecodable++;
        this.totalErrors++;
        this.liveMeter.record({ errors: 1 });
        break;
      case 'connection_error':
        acc.connectionErrors++;
        acc.delta.errors++;
        this.totalErrors++;
        this.liveMeter.record({ errors: 1 });
        break;
    }
  }

  /**
   * Register a newly-opened read stream and bump the live active-stream gauge.
   * Returns an id used to report served bytes and to close the stream.
   */
  streamOpened(info: {
    nzbHash: string;
    filename?: string;
    size: number;
    start: number;
  }): number {
    this.active++;
    this.totalStreamsOpened++;
    const id = ++this.streamSeq;
    const now = Date.now();
    this.streams.set(id, {
      id,
      nzbHash: info.nzbHash,
      filename: info.filename,
      size: info.size,
      start: info.start,
      bytesServed: 0,
      openedAt: now,
      lastChunkAt: now,
      emaBytesPerSec: 0,
      unratedBytes: 0,
    });
    return id;
  }

  /** Record bytes pushed to the client for a stream, updating its rate EMA. */
  streamBytes(id: number, bytes: number): void {
    const s = this.streams.get(id);
    if (!s || bytes <= 0) return;
    const now = Date.now();
    const dtMs = now - s.lastChunkAt;
    s.bytesServed += bytes;
    s.unratedBytes += bytes;
    this.totalBytesServed += bytes;
    if (dtMs > 0) {
      const instRate = (s.unratedBytes / dtMs) * 1000;
      const w = Math.exp(-dtMs / STREAM_RATE_TAU_MS);
      s.emaBytesPerSec = s.emaBytesPerSec * w + instRate * (1 - w);
      s.unratedBytes = 0;
    }
    s.lastChunkAt = now;
  }

  /** Decrement the live active-stream gauge and drop the stream record. */
  streamClosed(id: number): void {
    if (this.active > 0) this.active--;
    this.streams.delete(id);
  }

  /** Whether any in-flight read stream serves the given NZB. */
  hasStreamForHash(nzbHash: string): boolean {
    for (const s of this.streams.values()) {
      if (s.nzbHash === nzbHash) return true;
    }
    return false;
  }

  /**
   * Streams whose last pushed chunk (or open, if nothing was ever pushed) is
   * at least `thresholdMs` old. Feeds the idle-stream reaper; `now` is
   * injectable for tests.
   */
  idleStreams(thresholdMs: number, now = Date.now()): IdleStreamInfo[] {
    const out: IdleStreamInfo[] = [];
    for (const s of this.streams.values()) {
      const idleMs = now - s.lastChunkAt;
      if (idleMs >= thresholdMs) {
        out.push({
          id: s.id,
          nzbHash: s.nzbHash,
          filename: s.filename,
          idleMs,
          bytesServed: s.bytesServed,
          openedAt: s.openedAt,
        });
      }
    }
    return out;
  }

  /** Snapshot of in-flight read streams, with decayed current rates. */
  liveStreams(): LiveStreamInfo[] {
    const now = Date.now();
    const out: LiveStreamInfo[] = [];
    for (const s of this.streams.values()) {
      // Decay the rate toward 0 for streams that have stalled (player buffer
      // full) so a paused stream doesn't show its last burst speed forever.
      const idle = now - s.lastChunkAt;
      const bytesPerSec = Math.round(
        s.emaBytesPerSec * Math.exp(-Math.max(0, idle) / STREAM_RATE_TAU_MS)
      );
      out.push({
        id: String(s.id),
        nzbHash: s.nzbHash,
        filename: s.filename,
        size: s.size,
        start: s.start,
        bytesServed: s.bytesServed,
        bytesPerSec,
        openedAt: s.openedAt,
      });
    }
    return out.sort((a, b) => a.openedAt - b.openedAt);
  }

  /**
   * Mark the start of an article fetch on a provider. Paired with
   * {@link fetchEnded}; the union of in-flight intervals is the provider's
   * wall-clock busy time, used to derive an honest average download speed
   * (bytes / busy-seconds) that (unlike summed per-segment durations) doesn't
   * scale with connection count.
   */
  fetchStarted(providerId: string): void {
    const acc = this.get(providerId);
    if (acc.inFlight === 0) acc.busyStart = Date.now();
    acc.inFlight++;
  }

  /** Mark the end of an article fetch on a provider (success or failure). */
  fetchEnded(providerId: string): void {
    const acc = this.get(providerId);
    if (acc.inFlight > 0) acc.inFlight--;
    if (acc.inFlight === 0 && acc.busyStart != null) {
      acc.busyMsDelta += Date.now() - acc.busyStart;
      acc.busyStart = null;
    }
  }

  get activeStreams(): number {
    return this.active;
  }

  /**
   * Live per-provider view: cumulative counters plus a short-window
   * instantaneous download rate (bytes over the trailing interval).
   */
  providerNow(providerId: string): ProviderStatsSnapshot & {
    bytesPerSec: number;
    inFlight: number;
  } {
    const acc = this.get(providerId);
    const snap = this.snapshot().find((s) => s.providerId === providerId);
    const rate = this.providerRate.get(providerId);
    let bytesPerSec = 0;
    if (rate) {
      const dtMs = Date.now() - rate.lastAt;
      if (dtMs > 0) bytesPerSec = (rate.bytes / dtMs) * 1000;
    }
    return {
      providerId,
      segmentsFetched: snap?.segmentsFetched ?? 0,
      bytesDownloaded: snap?.bytesDownloaded ?? 0,
      missingSegments: snap?.missingSegments ?? 0,
      undecodableSegments: snap?.undecodableSegments ?? 0,
      connectionErrors: snap?.connectionErrors ?? 0,
      avgLatencyMs: snap?.avgLatencyMs ?? 0,
      p95LatencyMs: snap?.p95LatencyMs ?? 0,
      successRate: snap?.successRate ?? 1,
      bytesPerSec: Math.round(bytesPerSec),
      inFlight: acc.inFlight,
    };
  }

  /** Cumulative process-lifetime totals for the bandwidth card. */
  totals(): LifetimeTotals {
    return {
      bytesDownloaded: this.totalBytesDownloaded,
      bytesServed: this.totalBytesServed,
      streamsOpened: this.totalStreamsOpened,
      articles: this.totalArticles,
      errors: this.totalErrors,
      startedAt: this.startedAt,
    };
  }

  /**
   * Record one logical segment-cache lookup outcome. Arena delivery pins are
   * deliberately NOT counted by the pool, so hits + misses equals real lookup
   * attempts and the displayed hit rate is not inflated by the fetch itself.
   */
  cacheHit(kind: 'arena' | 'disk'): void {
    this.cacheHits++;
    if (kind === 'arena') this.arenaHits++;
    else this.diskHits++;
  }

  /** Record a segment-cache lookup that had to fall through to the network. */
  cacheMiss(): void {
    this.cacheMisses++;
  }

  cache(): CacheLookupStats {
    const total = this.cacheHits + this.cacheMisses;
    return {
      hits: this.cacheHits,
      misses: this.cacheMisses,
      hitRate: total > 0 ? this.cacheHits / total : 0,
      arenaHits: this.arenaHits,
      diskHits: this.diskHits,
    };
  }

  /** Live "now" tiles for the dashboard. */
  live(): LiveTiles {
    return { activeStreams: this.active, ...this.liveMeter.tiles() };
  }

  /**
   * Return per-provider counters accumulated since the previous drain and zero
   * them. Only providers with activity are returned. Cumulative counters and
   * the live meter are left untouched.
   */
  drain(): ProviderMetricDelta[] {
    const out: ProviderMetricDelta[] = [];
    const now = Date.now();
    for (const [providerId, acc] of this.providers) {
      // Fold any in-progress busy interval into the delta and re-anchor it, so
      // a still-active provider reports its wall-clock time incrementally.
      let busyMs = acc.busyMsDelta;
      acc.busyMsDelta = 0;
      if (acc.busyStart != null) {
        busyMs += now - acc.busyStart;
        acc.busyStart = now;
      }
      const d = acc.delta;
      if (
        d.articles ||
        d.bytes ||
        d.errors ||
        d.missing ||
        d.undecodable ||
        d.ttfbSamples
      ) {
        out.push({ providerId, ...d, wallClockMs: busyMs });
        acc.delta = {
          articles: 0,
          bytes: 0,
          errors: 0,
          missing: 0,
          undecodable: 0,
          sumDurationMs: 0,
          wallClockMs: 0,
          sumTtfbMs: 0,
          ttfbSamples: 0,
        };
      }
    }
    return out;
  }

  private get(providerId: string): ProviderAccumulator {
    let acc = this.providers.get(providerId);
    if (!acc) {
      acc = emptyAccumulator();
      this.providers.set(providerId, acc);
    }
    return acc;
  }

  /** Track a provider's trailing-byte download rate for the live tiles. */
  private noteProviderRate(providerId: string, bytes: number): void {
    const now = Date.now();
    let r = this.providerRate.get(providerId);
    if (!r) {
      r = { bytes: 0, lastAt: now, bytesPerSec: 0 };
      this.providerRate.set(providerId, r);
    }
    const dtMs = now - r.lastAt;
    if (dtMs > 0) {
      const inst = (r.bytes / dtMs) * 1000;
      const w = Math.exp(-dtMs / STREAM_RATE_TAU_MS);
      r.bytesPerSec = r.bytesPerSec * w + inst * (1 - w);
      r.bytes = 0;
      r.lastAt = now;
    }
    r.bytes += bytes;
  }

  snapshot(): ProviderStatsSnapshot[] {
    const out: ProviderStatsSnapshot[] = [];
    for (const [providerId, acc] of this.providers) {
      const sorted = [...acc.latencies].sort((a, b) => a - b);
      const avg =
        sorted.length > 0
          ? sorted.reduce((s, v) => s + v, 0) / sorted.length
          : 0;
      const p95 =
        sorted.length > 0
          ? sorted[
              Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))
            ]
          : 0;
      const attempts =
        acc.segmentsFetched + acc.missingSegments + acc.undecodableSegments;
      out.push({
        providerId,
        segmentsFetched: acc.segmentsFetched,
        bytesDownloaded: acc.bytesDownloaded,
        missingSegments: acc.missingSegments,
        undecodableSegments: acc.undecodableSegments,
        connectionErrors: acc.connectionErrors,
        avgLatencyMs: Math.round(avg),
        p95LatencyMs: Math.round(p95),
        successRate: attempts > 0 ? acc.segmentsFetched / attempts : 1,
      });
    }
    return out;
  }

  /** Reset all counters (after a drain flush, if deltas are desired). */
  reset(): void {
    this.providers.clear();
  }
}
