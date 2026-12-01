import { detectFileType, isMediaCategory } from './file-type.js';
import { FileStream, type SeekableStream, type SegmentMemo } from './file-stream.js';
import { MultiProviderPool } from './multi-provider-pool.js';
import type { Nzb, NzbFile } from '../nzb/model.js';
import { archiveKindOf, sevenZipVolumeNumber } from './archive/archive-volume.js';
import { openArchiveInner, type OpenInnerOptions } from './archive/open/opener.js';
import type { FileOpener } from './archive/open/layout.js';
import type { ArchiveKind } from './archive/archive-volume.js';
import { DEFAULT_ENGINE_OPTIONS, type EngineOptions } from '../types.js';

const VIDEO_RE = /\.(mkv|mp4|m4v|avi|ts|webm|mov|m2ts)$/i;
const ARCHIVE_PART_RE = /\.(rar|r\d{2,3}|7z(\.\d+)?|zip|s\d{2,3}|t\d{2,3})$/i;

export function pickVideoFile(nzb: Nzb): NzbFile | undefined {
  return nzb.files
    .filter((f) => f.filename && VIDEO_RE.test(f.filename))
    .sort((a, b) => b.encodedSize - a.encodedSize)[0];
}

export function isArchiveNzb(nzb: Nzb): boolean {
  if (pickVideoFile(nzb)) return false;
  return nzb.files.some((f) => ARCHIVE_PART_RE.test(f.filename ?? f.subject));
}

function archiveSetFor(nzb: Nzb): { kind: ArchiveKind; memberIndices: number[]; index: number } | undefined {
  const files = nzb.files.map((f, i) => ({ index: i, filename: f.filename ?? '' }));
  // Prefer RAR if both somehow present
  for (const kind of ['rar', '7z'] as const) {
    const members = files
      .map((f) => ({ ...f, volume: kind === 'rar' ? rarVolumeNumber(f.filename) : sevenZipVolumeNumber(f.filename) }))
      .filter((f) => f.volume >= 0)
      .sort((a, b) => a.volume - b.volume || a.filename.localeCompare(b.filename));
    if (members.length) return { kind, memberIndices: members.map((m) => m.index), index: members[0].index };
  }
  // fallback: detect by any file
  const any = files.find((f) => archiveKindOf(f.filename));
  if (!any) return undefined;
  const k = archiveKindOf(any.filename)!;
  return { kind: k, memberIndices: files.filter((f) => archiveKindOf(f.filename) === k).map((f) => f.index), index: any.index };
}

function rarVolumeNumber(filename: string): number {
  let m = filename.match(/\.part(\d+)\.rar$/i); if (m) return parseInt(m[1], 10);
  m = filename.match(/\.r(\d+)$/i); if (m) return parseInt(m[1], 10) + 1;
  m = filename.match(/\.([s-z])(\d{2})$/i); if (m) return 1 + (m[1].toLowerCase().charCodeAt(0) - 'r'.charCodeAt(0)) * 100 + parseInt(m[2], 10);
  if (/\.rar$/i.test(filename)) return 0;
  return -1;
}

export async function openArchiveNzbVideo(nzb: Nzb, pool: MultiProviderPool, opts: EngineOptions = DEFAULT_ENGINE_OPTIONS): Promise<{ stream: SeekableStream; filename: string }> {
  const set = archiveSetFor(nzb);
  if (!set) throw new Error('No supported archive set found in NZB');
  const memo: SegmentMemo = { index: -1, begin: 0, end: 0, len: 0 };
  const opener: FileOpener = async (index, knownSize, sharedMemo, exact) => {
    const f = nzb.files[index];
    const fs = new FileStream(pool, { segments: f.segments, filename: f.filename, knownSize, exactSize: exact }, nzb.hash, opts, sharedMemo ?? memo);
    await fs.open();
    return fs;
  };
  const openOpts: OpenInnerOptions = { openConcurrency: 8, concurrency: 4, windowBytes: 1 << 20, prefetchWindows: 16 };
  const opened = await openArchiveInner(set, opener, undefined, openOpts);
  return { stream: opened.stream, filename: opened.path.split('/').pop() || opened.path };
}
