import type { Nzb } from './nzb/model.js';
import type { MultiProviderPool } from './pool/multi-provider-pool.js';
import { CommandPriority, type NzbSegmentRef } from './types.js';

/**
 * Cheap, bounded release availability check.
 *
 * The engine already has the STAT primitives (low-priority, no download
 * budget); this module turns them into a listing-time verdict. It samples a
 * spread of segments across the release and asks every provider whether each
 * exists. A release is only called `dead` when the *entire* sample is absent on
 * every provider and at least three segments were answered — a conservative
 * rule so a transient provider hiccup can never hide a playable release.
 *
 * This deliberately does not open a stream or parse archive layouts: it is the
 * fast "are the articles still there?" gate, not a full playability proof.
 */
export interface PrecheckResult {
  verdict: 'ok' | 'dead' | 'unknown';
  /** Segments that got a definitive answer (present or absent). */
  checked: number;
  present: number;
  absent: number;
}

/** Segments sampled per release. Spread across the whole file set. */
export const PRECHECK_SAMPLE = 8;
/** Concurrent STAT probes per release. */
const PRECHECK_WORKERS = 4;
/** Minimum definitive answers before a release may be judged dead. */
const DEAD_MIN_ANSWERS = 3;

/** Evenly spread, de-duplicated segment sample across every file in the NZB. */
export function sampleSegments(nzb: Nzb, max = PRECHECK_SAMPLE): NzbSegmentRef[] {
  const all: NzbSegmentRef[] = [];
  const seen = new Set<string>();
  for (const file of nzb.files) {
    for (const seg of file.segments) {
      if (!seg.messageId || seen.has(seg.messageId)) continue;
      seen.add(seg.messageId);
      all.push({ messageId: seg.messageId, number: seg.number, bytes: seg.bytes });
    }
  }
  if (max <= 0) return [];
  if (all.length <= max) return all;
  if (max === 1) return [all[0]];
  const pick: NzbSegmentRef[] = [];
  const added = new Set<string>();
  for (let i = 0; i < max; i++) {
    const seg = all[Math.round((i * (all.length - 1)) / (max - 1))];
    if (seg && !added.has(seg.messageId)) {
      added.add(seg.messageId);
      pick.push(seg);
    }
  }
  return pick;
}

/**
 * STAT-audit a sample of a release. Never throws: an unusable pool or an
 * all-unknown sample yields `unknown`, which callers treat as "keep it".
 */
export async function precheckNzb(
  nzb: Nzb,
  pool: MultiProviderPool,
  signal?: AbortSignal
): Promise<PrecheckResult> {
  const segments = sampleSegments(nzb);
  if (!segments.length) return { verdict: 'unknown', checked: 0, present: 0, absent: 0 };

  let present = 0;
  let absent = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (signal?.aborted) return;
      const i = next++;
      if (i >= segments.length) return;
      try {
        // `statSegmentDetailed` tries every provider and reports whether any
        // one gave a definitive answer; a throw (all unreachable) stays unknown.
        const detail = await pool.statSegmentDetailed(
          segments[i].messageId,
          signal,
          nzb.hash,
          undefined,
          CommandPriority.Low
        );
        if (detail.present) present++;
        else if (detail.answered) absent++;
      } catch {
        // transient/unreachable: counts toward neither side
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PRECHECK_WORKERS, segments.length) }, worker)
  );

  const checked = present + absent;
  // `dead` needs a complete, un-aborted sample that is absent everywhere; any
  // present article, unanswered segment, or expired budget stays `unknown`.
  const verdict: PrecheckResult['verdict'] =
    present > 0
      ? 'ok'
      : !signal?.aborted && checked === segments.length && checked >= DEAD_MIN_ANSWERS
        ? 'dead'
        : 'unknown';
  return { verdict, checked, present, absent };
}
