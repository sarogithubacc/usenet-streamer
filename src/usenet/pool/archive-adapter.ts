import crypto from 'node:crypto';
import path from 'node:path';
import pLimit from 'p-limit';
import { FileStream, type SeekableStream, type SegmentMemo } from './file-stream.js';
import { MultiProviderPool } from './multi-provider-pool.js';
import type { Nzb, NzbFile } from '../nzb/model.js';
import { parseSubjectFilename } from '../nzb/subject.js';
import { isProbablyObfuscated } from '../nzb/obfuscation.js';
import { detectFileType, extensionForFormat, type DetectedType } from './file-type.js';
import { CommandPriority, DEFAULT_ENGINE_OPTIONS, type EngineOptions } from '../types.js';
import {
  archiveKindOf,
  groupNumericSplitSets,
  type NumericSplitGroup,
} from './archive/archive-volume.js';
import {
  groupByVolumeIdentity,
  identifyRarVolume,
  type IdentifiedFile,
} from './archive/volume-identity.js';
import {
  deserializeArchiveLayout,
  rebuildArchiveStream,
  serializeArchiveLayout,
  type ArchiveStreamLayout,
  type FileOpener,
} from './archive/open/layout.js';
import {
  inspectArchiveSets,
  type ArchiveInnerEntry,
  type ArchiveSetSpec,
  type ContentFileRef,
} from './archive/open/sets.js';
import { NotStreamableError } from './archive/errors.js';
import { MAX_ARCHIVE_PASSWORD } from './archive/crypto/password.js';
import {
  deleteArchivePlan,
  loadArchivePlan,
  saveArchivePlan,
  type ArchivePlanRecord,
} from '../../release-store.js';
import {
  HoleAccumulator,
  classifyHoles,
  type HoleByteMap,
  type HoleHooks,
} from '../holes.js';
import { JoinedStream, type JoinedMember } from './joined-stream.js';
import { decodePar2, par2Md5_16k } from '../par2/decode.js';
import { createLogger } from '../../logging/logger.js';

const logger = createLogger('archive-adapter');

/** Playback tuning for the final inner stream. One NZB segment ≈ one window. */
const ARCHIVE_WINDOW_BYTES = 1 << 20;
const ARCHIVE_CONCURRENCY = 8;
const ARCHIVE_PREFETCH_WINDOWS = 32;

export interface ArchiveOpenOptions {
  /** Password extracted from the NZB `<meta>` / release name. */
  password?: string;
  /** Hole (all-providers miss) pad-vs-fail hook for the final range stream. */
  onHole?: (info: {
    windowOffset: number;
    windowLength: number;
    kind: 'missing' | 'undecodable';
  }) => 'pad' | 'fail';
  /** Persisted damage to zero-fill without provider failover. */
  knownHole?: (offset: number, length: number) => boolean;
  /**
   * Session hole registry. The adapter seeds it from the persisted layout,
   * records every padded window into it, and writes it back to the layout so a
   * replay pre-pads without provider failover.
   */
  holeBytes?: HoleByteMap;
  signal?: AbortSignal;
}

export interface OpenedArchive {
  stream: SeekableStream;
  filename: string;
  size: number;
  /** Whether this open came from the persisted layout cache. */
  cached: boolean;
}

function mediaCategory(name: string): 'video' | 'audio' | undefined {
  const cat = detectFileType(Buffer.alloc(0), name).category;
  return cat === 'video' || cat === 'audio' ? cat : undefined;
}

/** Scene sample clips are never the feature; keep them as last resort only. */
const SAMPLE_RE = /(^|[.\s_-])sample([.\s_-]|$)/i;

/** Whether a filename marks a scene sample clip rather than the feature. */
export function looksLikeSample(filename: string): boolean {
  return SAMPLE_RE.test(path.basename(filename));
}

/** The largest directly-playable file in a plain (non-archive) NZB. */
export function pickVideoFile(nzb: Nzb): NzbFile | undefined {
  const videos = nzb.files
    .filter((f) => f.filename && detectFileType(Buffer.alloc(0), f.filename).category === 'video')
    .sort((a, b) => b.encodedSize - a.encodedSize);
  const features = videos.filter((f) => !looksLikeSample(f.filename!));
  return (features.length ? features : videos)[0];
}

function fileRefs(nzb: Nzb): ContentFileRef[] {
  return nzb.files
    .map((f, index) => ({
      index,
      filename: f.filename,
      size: undefined,
      segments: f.segments.length,
      firstSegmentNumber: f.segments[0]?.number,
    }))
    .filter((f) => !!f.filename);
}

/** Whether the NZB carries archive volumes (RAR/7z/numeric-split) at all. */
export function hasArchiveContent(nzb: Nzb): boolean {
  if (nzb.files.some((f) => f.filename && archiveKindOf(f.filename))) return true;
  return groupNumericSplitSets(fileRefs(nzb)).length > 0;
}

export function isArchiveNzb(nzb: Nzb): boolean {
  return !pickVideoFile(nzb) && hasArchiveContent(nzb);
}

/** First (lowest-numbered) segment, the one holding the file's leading bytes. */
function firstSegmentOf(file: NzbFile): NzbFile['segments'][number] | undefined {
  let best: NzbFile['segments'][number] | undefined;
  for (const s of file.segments) {
    if (!best || s.number < best.number) best = s;
  }
  return best;
}

/** Probe only the leading bytes, enough for magic detection. */
async function probeHeadBytes(
  nzb: Nzb,
  file: NzbFile,
  pool: MultiProviderPool,
  signal?: AbortSignal,
  index?: number,
  heads?: Map<number, Buffer>
): Promise<Buffer | undefined> {
  if (index !== undefined && heads?.has(index)) return heads.get(index);
  const seg = firstSegmentOf(file);
  if (!seg) return undefined;
  const data = await pool.fetchSegment(
    { messageId: seg.messageId, number: seg.number, bytes: seg.bytes },
    nzb.hash,
    signal,
    CommandPriority.High
  );
  const head = data.body.subarray(0, 16 * 1024);
  if (index !== undefined) heads?.set(index, head);
  return head;
}

async function probeFileType(
  nzb: Nzb,
  file: NzbFile,
  pool: MultiProviderPool,
  signal?: AbortSignal,
  index?: number,
  heads?: Map<number, Buffer>
): Promise<DetectedType | undefined> {
  const head = await probeHeadBytes(nzb, file, pool, signal, index, heads);
  return head ? detectFileType(head, file.filename) : undefined;
}

const PAR2_MAGIC = Buffer.from('PAR2\x00PKT', 'latin1');
const PAR2_MAX_BYTES = 32 * 1024 * 1024;
const PAR2_PROBE_LIMIT = 24;

/** Fetch a small file body (PAR2 index) with ordered segments in parallel. */
async function fetchFileBytes(
  nzb: Nzb,
  file: NzbFile,
  pool: MultiProviderPool,
  signal?: AbortSignal
): Promise<Buffer> {
  const segs = [...file.segments].sort((a, b) => a.number - b.number);
  const limit = pLimit(8);
  const parts = await Promise.all(
    segs.map((seg) =>
      limit(() =>
        pool.fetchSegment(
          { messageId: seg.messageId, number: seg.number, bytes: seg.bytes },
          nzb.hash,
          signal,
          CommandPriority.Low
        )
      )
    )
  );
  return Buffer.concat(parts.map((d) => d.body));
}

/**
 * Recover real filenames for obfuscated posts from the PAR2 FileDescription
 * index (md5-of-first-16k → name). This is what makes fully obfuscated 7z
 * volume sets groupable and gives players a proper display name. Best-effort:
 * any failure leaves the NZB names untouched.
 */
export async function recoverPar2Names(
  nzb: Nzb,
  pool: MultiProviderPool,
  signal?: AbortSignal,
  heads?: Map<number, Buffer>
): Promise<boolean> {
  const files = nzb.files.map((file, index) => ({ file, index }));
  const need = files.filter(
    ({ file }) =>
      file.segments.length > 0 &&
      !!file.filename &&
      isProbablyObfuscated(file.filename)
  );
  if (!need.length) return false;

  // Prefer a name-known PAR2 index; fall back to probing unknown heads for the
  // magic, covering posts whose PAR2 subject is obfuscated too.
  let par2 = files
    .filter(
      ({ file }) =>
        file.segments.length > 0 && /\.par2$/i.test(file.filename ?? '')
    )
    .sort((a, b) => a.file.encodedSize - b.file.encodedSize)[0];
  if (!par2) {
    const unknown = files
      .filter(({ file }) => {
        if (!file.segments.length) return false;
        const type = detectFileType(Buffer.alloc(0), file.filename);
        return (
          type.category !== 'video' &&
          type.category !== 'audio' &&
          type.category !== 'archive' &&
          type.category !== 'subtitle'
        );
      })
      .sort((a, b) => a.file.encodedSize - b.file.encodedSize)
      .slice(0, PAR2_PROBE_LIMIT);
    const limit = pLimit(6);
    const found: Array<{ file: NzbFile; index: number }> = [];
    await Promise.all(
      unknown.map(({ file, index }) =>
        limit(async () => {
          try {
            const head = await probeHeadBytes(
              nzb,
              file,
              pool,
              signal,
              index,
              heads
            );
            if (head?.subarray(0, 8).equals(PAR2_MAGIC)) {
              found.push({ file, index });
            }
          } catch {
            // A dead candidate is not a reason to abort recovery.
          }
        })
      )
    );
    par2 = found.sort((a, b) => a.file.encodedSize - b.file.encodedSize)[0];
  }
  if (!par2 || par2.file.encodedSize > PAR2_MAX_BYTES) return false;

  let par2Index: ReturnType<typeof decodePar2> | undefined;
  try {
    par2Index = decodePar2(await fetchFileBytes(nzb, par2.file, pool, signal));
  } catch (err) {
    logger.debug(
      { hash: nzb.hash, par2: par2.file.filename, err: (err as Error)?.message },
      'par2 filename recovery failed'
    );
    return false;
  }
  if (!par2Index.byMd5_16k.size) return false;

  const limit = pLimit(6);
  let renamed = 0;
  await Promise.all(
    need.map(({ file, index: fileIndex }) =>
      limit(async () => {
        try {
          const head = await probeHeadBytes(
            nzb,
            file,
            pool,
            signal,
            fileIndex,
            heads
          );
          if (!head) return;
          const desc = par2Index.byMd5_16k.get(par2Md5_16k(head));
          if (!desc || !desc.filename || desc.filename === file.filename) return;
          file.filename = desc.filename;
          renamed++;
        } catch {
          // Keep the original name on any probe failure.
        }
      })
    )
  );
  if (renamed) {
    logger.info(
      { hash: nzb.hash, renamed, par2: par2.file.filename },
      'recovered filenames from par2'
    );
  }
  return renamed > 0;
}

/**
 * Filename-independent media detection: obfuscated posts often keep a random
 * `.bin`/no extension, so the container magic is the only signal. Probes the
 * largest candidates only, and returns the first playable video/audio file.
 */
export async function detectPlainMedia(
  nzb: Nzb,
  pool: MultiProviderPool,
  signal?: AbortSignal,
  maxProbes = 6
): Promise<{ file: NzbFile; index: number; type: DetectedType } | undefined> {
  const candidates = nzb.files
    .map((file, index) => ({
      file,
      index,
      type: detectFileType(Buffer.alloc(0), file.filename),
    }))
    .filter(
      (c) =>
        c.file.segments.length > 0 &&
        c.type.category !== 'par2' &&
        c.type.category !== 'subtitle' &&
        c.type.category !== 'archive'
    )
    .sort((a, b) => b.file.encodedSize - a.file.encodedSize);

  let lastErr: unknown;
  let probes = 0;
  for (const c of candidates) {
    if (probes >= maxProbes) break;
    // Known media still wins without a network round-trip.
    if (c.type.streamable) return { file: c.file, index: c.index, type: c.type };
    probes++;
    try {
      const type = await probeFileType(nzb, c.file, pool, signal, c.index);
      if (type?.streamable) return { file: c.file, index: c.index, type };
    } catch (err) {
      // A dead article on a non-target file must not veto the release.
      lastErr = err;
      logger.debug(
        { hash: nzb.hash, index: c.index, err: (err as Error)?.message },
        'media probe failed; trying next file'
      );
    }
  }
  if (lastErr) throw lastErr;
  return undefined;
}

/**
 * Numeric splits (`x.001..x.NNN`) are one byte stream. Only RAR/7z joins are
 * usable as an archive set here; a media join keeps its plain-file path.
 */
async function numericSplitArchiveSets(
  nzb: Nzb,
  pool: MultiProviderPool,
  signal?: AbortSignal,
  heads?: Map<number, Buffer>
): Promise<ArchiveSetSpec[]> {
  const groups: NumericSplitGroup[] = groupNumericSplitSets(fileRefs(nzb));
  const sets: ArchiveSetSpec[] = [];
  for (const group of groups) {
    const firstIndex = group.members[0]?.index;
    const first = firstIndex !== undefined ? nzb.files[firstIndex] : undefined;
    if (!first) continue;
    try {
      const type = await probeFileType(nzb, first, pool, signal, firstIndex, heads);
      if (type?.category === 'archive' && (type.format === 'rar' || type.format === '7z')) {
        sets.push({
          kind: type.format,
          index: firstIndex,
          memberIndices: group.members.map((m) => m.index),
          joined: true,
        });
      }
    } catch (err) {
      logger.debug(
        { hash: nzb.hash, index: firstIndex, err: (err as Error)?.message },
        'numeric-split magic probe failed'
      );
    }
  }
  return sets;
}

/**
 * Recover RAR sets whose filenames carry no volume scheme (fully obfuscated
 * posts): probe each unplaced file's head, read the volume identity from the
 * RAR headers, then rebuild a complete split chain. RAR only; split-7z volumes
 * after `.7z.001` have no per-volume header.
 */
async function identityRarArchiveSets(
  nzb: Nzb,
  pool: MultiProviderPool,
  signal?: AbortSignal,
  heads?: Map<number, Buffer>
): Promise<ArchiveSetSpec[]> {
  const numeric = new Set(
    groupNumericSplitSets(fileRefs(nzb)).flatMap((g) =>
      g.members.map((m) => m.index)
    )
  );
  const candidates = nzb.files
    .map((file, index) => ({ file, index }))
    .filter(({ file, index }) => {
      if (!file.segments.length || numeric.has(index)) return false;
      const name = file.filename ?? '';
      if (archiveKindOf(name)) return false;
      const type = detectFileType(Buffer.alloc(0), name);
      return (
        type.category !== 'par2' &&
        type.category !== 'subtitle' &&
        !type.streamable
      );
    })
    .slice(0, 64);
  if (candidates.length < 1) return [];

  const limit = pLimit(6);
  const identified: IdentifiedFile[] = [];
  await Promise.all(
    candidates.map(({ file, index }) =>
      limit(async () => {
        try {
          const head = await probeHeadBytes(nzb, file, pool, signal, index, heads);
          if (!head) return;
          const identity = await identifyRarVolume(head);
          if (identity) identified.push({ index, identity });
        } catch (err) {
          logger.debug(
            { hash: nzb.hash, index, err: (err as Error)?.message },
            'rar identity probe failed'
          );
        }
      })
    )
  );
  if (identified.length < 1) return [];
  const sets = groupByVolumeIdentity(identified);
  if (sets.length) {
    logger.info(
      {
        hash: nzb.hash,
        sets: sets.length,
        volumes: sets.reduce((n, s) => n + s.memberIndices.length, 0),
      },
      'recovered obfuscated RAR volume set'
    );
  }
  return sets;
}

export interface OpenedJoined {
  stream: SeekableStream;
  filename: string;
  size: number;
}
/**
 * Open a raw numeric-split **media** post (`Movie.mkv.001..NNN`) as one
 * concatenated stream. Returns undefined when no numeric group is media, so
 * the caller can fall through to archive inspection.
 */
export async function openJoinedMediaNzb(
  nzb: Nzb,
  pool: MultiProviderPool,
  opts: EngineOptions = DEFAULT_ENGINE_OPTIONS,
  signal?: AbortSignal,
  holeBytes?: HoleByteMap
): Promise<OpenedJoined | undefined> {
  const groups = groupNumericSplitSets(fileRefs(nzb));
  if (!groups.length) return undefined;
  const limit = pLimit(ARCHIVE_CONCURRENCY);
  for (const group of groups) {
    // Populated after members open; hooks only fire during reads, so global
    // (joined-file) hole offsets are available by then.
    const starts = new Map<number, number>();
    const firstIndex = group.members[0]?.index;
    const first = firstIndex !== undefined ? nzb.files[firstIndex] : undefined;
    if (!first) continue;
    let type: DetectedType | undefined;
    try {
      type = await probeFileType(nzb, first, pool, signal);
    } catch (err) {
      logger.debug(
        { hash: nzb.hash, index: firstIndex, err: (err as Error)?.message },
        'numeric-split media probe failed'
      );
      continue;
    }
    if (!type?.streamable) continue;

    const opened = await Promise.all(
      group.members.map((member) =>
        limit(async () => {
          const file = nzb.files[member.index];
          if (!file) throw new Error(`numeric split ${member.index} missing`);
          const holeMap = new HoleAccumulator();
          const segBytes = Math.max(
            1,
            Math.round(file.encodedSize / Math.max(1, file.segments.length))
          );
          const hooks: HoleHooks = {
            onHole: (info) => {
              if (info.segmentIndex === undefined) return 'pad';
              if (info.segmentIndex === 0) return 'fail';
              holeMap.add(info.nzbFileIndex, info.segmentIndex);
              const verdict = classifyHoles(
                holeMap.runsForFiles(new Set([info.nzbFileIndex])),
                undefined,
                segBytes
              );
              if (verdict === 'failed') return 'fail';
              if (info.targetOffset !== undefined && holeBytes) {
                holeBytes.add(
                  (starts.get(info.nzbFileIndex) ?? 0) + info.targetOffset,
                  info.bytes
                );
              }
              return 'pad';
            },
          };
          const stream = new FileStream(
            pool,
            { segments: file.segments, filename: file.filename },
            nzb.hash,
            opts,
            undefined,
            { hooks, fileIndex: member.index }
          );
          await stream.open(signal);
          return stream;
        })
      )
    );

    let cursor = 0;
    const members: JoinedMember[] = opened.map((stream, i) => {
      const start = cursor;
      starts.set(group.members[i].index, start);
      cursor += stream.size();
      return { stream, start, end: cursor };
    });
    const base = path.basename(group.baseName);
    const ext = extensionForFormat(type.format);
    const filename =
      ext && !new RegExp(`\\.${ext}$`, 'i').test(base) ? `${base}.${ext}` : base;
    const joined = new JoinedStream(members, filename, {
      windowBytes: ARCHIVE_WINDOW_BYTES,
      concurrency: ARCHIVE_CONCURRENCY,
      prefetchWindows: ARCHIVE_PREFETCH_WINDOWS,
      slotBank: pool.slotBank,
    });
    logger.info(
      { hash: nzb.hash, file: filename, parts: members.length, size: joined.size() },
      'numeric-split media joined'
    );
    return { stream: joined, filename, size: joined.size() };
  }
  return undefined;
}

/** NZB `<meta type="password">`, else a `{{password}}` token in the subject. */
function extractPassword(nzb: Nzb): string | undefined {
  const fromMeta = nzb.meta?.password?.trim();
  if (fromMeta && fromMeta.length <= MAX_ARCHIVE_PASSWORD) return fromMeta;
  const subject = nzb.files[0]?.subject ?? '';
  const m = /\{\{([^{}]{1,512})\}\}|\{([^{}]{1,512})\}/.exec(subject);
  const token = (m?.[1] ?? m?.[2])?.trim();
  return token && token.length <= MAX_ARCHIVE_PASSWORD ? token : undefined;
}

function openerFor(nzb: Nzb, pool: MultiProviderPool, opts: EngineOptions): FileOpener {
  const memo: SegmentMemo = { index: -1, begin: 0, end: 0, len: 0 };
  return async (index, knownSize, sharedMemo, exact) => {
    const f = nzb.files[index];
    if (!f) throw new Error(`archive volume index ${index} out of range`);
    const fs = new FileStream(
      pool,
      { segments: f.segments, filename: f.filename, knownSize, exactSize: exact },
      nzb.hash,
      opts,
      sharedMemo ?? memo
    );
    await fs.open();
    return fs;
  };
}

function isMediaEntry(e: ArchiveInnerEntry): boolean {
  return (
    e.streamable &&
    !!e.layout &&
    (e.category === 'video' || e.category === 'audio')
  );
}

function chooseEntry(sets: Awaited<ReturnType<typeof inspectArchiveSets>>): ArchiveInnerEntry | undefined {
  const all = sets.flatMap((s) => s.inner).filter(isMediaEntry);
  if (!all.length) return undefined;
  const videos = all.filter((e) => e.category === 'video');
  return (videos.length ? videos : all).sort((a, b) => b.size - a.size)[0];
}

function displayName(nzb: Nzb, innerPath: string): string {
  const base = path.basename(innerPath);
  if (!isProbablyObfuscated(base)) return base;
  for (const f of nzb.files) {
    const candidate = parseSubjectFilename(f.subject);
    if (candidate && mediaCategory(candidate)) return path.basename(candidate);
  }
  return base;
}

function isDefinitiveOpenFailure(err: unknown): boolean {
  const name = (err as Error)?.name;
  return (
    name === 'ArticleNotFoundError' ||
    name === 'YencDecodeError' ||
    name === 'NotStreamableError' ||
    name === 'ArchiveEncryptedError' ||
    name === 'ArchiveBadPasswordError'
  );
}

/**
 * Open the main video inside a RAR/7z/numeric-split NZB by random access.
 *
 * Fast path: rebuild directly from a cached {@link ArchiveStreamLayout} — no
 * volume probing and no archive header parsing. Cold path: inspect every
 * archive set in parallel (multi-set/season-pack aware), pick the largest
 * video, persist its layout, then rebuild.
 */
export async function openArchiveNzbVideo(
  nzb: Nzb,
  pool: MultiProviderPool,
  opts: EngineOptions = DEFAULT_ENGINE_OPTIONS,
  archiveOpts: ArchiveOpenOptions = {}
): Promise<OpenedArchive> {
  const startedAt = Date.now();
  const password = archiveOpts.password ?? extractPassword(nzb) ?? '';
  const passwordHash = crypto
    .createHash('sha256')
    .update(password)
    .digest('hex')
    .slice(0, 32);
  const opener = openerFor(nzb, pool, opts);
  const holeBytes = archiveOpts.holeBytes;
  let planRecord: ArchivePlanRecord | undefined;
  let holeSaveTimer: NodeJS.Timeout | undefined;
  const persistHoles = (): void => {
    if (!holeBytes || !planRecord || holeSaveTimer) return;
    holeSaveTimer = setTimeout(() => {
      holeSaveTimer = undefined;
      if (!holeBytes || !planRecord) return;
      planRecord.holes = holeBytes.serialize();
      void saveArchivePlan(nzb.hash, planRecord);
    }, 1_000);
    holeSaveTimer.unref?.();
  };
  const userOnHole = archiveOpts.onHole;
  const onHole: ArchiveOpenOptions['onHole'] =
    userOnHole || holeBytes
      ? (info) => {
          // A persisted hole was already accounted when it was first proven.
          if (holeBytes?.covers(info.windowOffset, info.windowLength)) return 'pad';
          const decision = userOnHole ? userOnHole(info) : 'pad';
          if (decision === 'pad' && holeBytes) {
            holeBytes.add(info.windowOffset, info.windowLength);
            // Publish immediately so a replay in this process (even before the
            // debounced disk write) sees the confirmed hole and pads it without
            // asking providers again.
            if (planRecord) planRecord.holes = holeBytes.serialize();
            persistHoles();
          }
          return decision;
        }
      : undefined;
  const knownHole =
    archiveOpts.knownHole ??
    (holeBytes
      ? (offset: number, length: number) => holeBytes!.covers(offset, length)
      : undefined);
  const streamOpts = {
    password,
    openConcurrency: ARCHIVE_CONCURRENCY,
    concurrency: ARCHIVE_CONCURRENCY,
    windowBytes: ARCHIVE_WINDOW_BYTES,
    prefetchWindows: ARCHIVE_PREFETCH_WINDOWS,
    onHole,
    knownHole,
    slotBank: pool.slotBank,
  };

  // ---- fast path: persisted layout ----------------------------------------
  const plan = await loadArchivePlan(nzb.hash);
  if (plan && plan.passwordHash === passwordHash) {
    const layout = deserializeArchiveLayout(plan.layout);
    if (layout && layout.memberIndices.every((i) => i >= 0 && i < nzb.files.length)) {
      planRecord = plan;
      // Replay fast path: seed confirmed damage so matching windows never
      // touch a provider that already answered missing.
      if (holeBytes && plan.holes) holeBytes.load(plan.holes);
      try {
        const stream = await rebuildArchiveStream(layout, opener, streamOpts);
        const size = stream.size();
        logger.debug(
          { hash: nzb.hash, file: plan.filename, size, latency: Date.now() - startedAt },
          'archive stream rebuilt from cached layout'
        );
        return {
          stream,
          filename: plan.filename || path.basename(plan.innerPath),
          size,
          cached: true,
        };
      } catch (err) {
        logger.warn(
          { hash: nzb.hash, err: (err as Error)?.message },
          'cached archive layout failed; re-inspecting'
        );
        if (isDefinitiveOpenFailure(err)) await deleteArchivePlan(nzb.hash);
      }
    } else {
      await deleteArchivePlan(nzb.hash);
    }
  }

  // ---- cold path: inspect all archive sets --------------------------------
  // Numeric-split joins carry no per-volume names, so their kind comes from
  // the first chunk's magic. Probing only happens when such a group exists.
  // Heads collected here are reused by the archive parser, so each volume's
  // leading article is fetched once during a cold open.
  const heads = new Map<number, Buffer>();
  // Direct callers may not have run name recovery; a released set with no
  // name-grouped archive is exactly the obfuscated case PAR2 fixes.
  if (!nzb.files.some((f) => f.filename && archiveKindOf(f.filename))) {
    await recoverPar2Names(nzb, pool, archiveOpts.signal, heads);
  }
  const extraSets = [
    ...(await numericSplitArchiveSets(nzb, pool, archiveOpts.signal, heads)),
    ...(await identityRarArchiveSets(nzb, pool, archiveOpts.signal, heads)),
  ];
  const sets = await inspectArchiveSets(fileRefs(nzb), opener, {
    password,
    concurrency: ARCHIVE_CONCURRENCY,
    parseConcurrency: ARCHIVE_CONCURRENCY,
    extraSets,
    heads,
    signal: archiveOpts.signal,
  });
  const chosen = chooseEntry(sets);
  if (!chosen || !chosen.layout) {
    const failure = sets.find((s) => s.failure)?.failure;
    const reason =
      failure === 'article_not_found'
        ? 'articles missing on every provider'
        : failure === 'encrypted'
          ? 'archive is encrypted (password required)'
          : failure === 'bad_password'
            ? 'archive password is incorrect'
            : 'no streamable video in archive (compressed/solid/unsupported layout)';
    throw new NotStreamableError('archive_no_video', reason);
  }

  const filename = displayName(nzb, chosen.path);
  const layout: ArchiveStreamLayout = chosen.layout;
  planRecord = {
    innerPath: chosen.path,
    filename,
    passwordHash,
    layout: serializeArchiveLayout(layout),
    // Header inspection may already have proven damage; keep it so the very
    // first replay does not have to rediscover it.
    holes: holeBytes?.serialize(),
    savedAt: Date.now(),
  };
  await saveArchivePlan(nzb.hash, planRecord);

  const stream = await rebuildArchiveStream(layout, opener, streamOpts);
  const size = stream.size();
  logger.info(
    {
      hash: nzb.hash,
      file: filename,
      size,
      sets: sets.length,
      cached: false,
      latency: Date.now() - startedAt,
    },
    'archive stream opened (layout cached for replay)'
  );
  return { stream, filename, size, cached: false };
}
