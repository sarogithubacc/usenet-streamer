import { Readable } from 'node:stream';
import type { SeekableStream } from './file-stream.js';
import { ParallelRangeStream } from './archive/range-stream.js';
import type { SlotBank } from './slot-bank.js';

/** One byte-range slice of the logical joined file. */
export interface JoinedMember {
  stream: SeekableStream;
  /** First logical offset of this member. */
  start: number;
  /** One past the last logical offset. */
  end: number;
}

/** Playback tuning shared with the archive range stream. */
export interface JoinedStreamOptions {
  windowBytes: number;
  concurrency: number;
  prefetchWindows: number;
  slotBank?: SlotBank;
}

/**
 * A {@link SeekableStream} over raw numeric splits (`.001`, `.002`, ...): each
 * member is an opened plain stream and the logical file is their in-order
 * concatenation. Reads may span a member boundary, so the window walker just
 * sees one random-access source.
 */
export class JoinedStream implements SeekableStream {
  private readonly _size: number;

  constructor(
    private readonly members: JoinedMember[],
    readonly filename: string | undefined,
    private readonly opts: JoinedStreamOptions
  ) {
    this._size = members.length ? members[members.length - 1].end : 0;
  }

  size(): number {
    return this._size;
  }

  async open(): Promise<void> {
    // Members are opened by the factory before construction.
  }

  async readAt(offset: number, length: number): Promise<Buffer> {
    if (length <= 0 || offset >= this._size) return Buffer.alloc(0);
    const want = Math.min(length, this._size - Math.max(0, offset));
    const dst = Buffer.allocUnsafe(want);
    const written = await this.readAtInto(dst, 0, offset, length);
    return written === dst.length ? dst : dst.subarray(0, written);
  }

  async readAtInto(
    dst: Buffer,
    dstOffset: number,
    offset: number,
    length: number,
    signal?: AbortSignal
  ): Promise<number> {
    if (length <= 0 || offset >= this._size) return 0;
    let pos = Math.max(0, offset);
    let remaining = Math.min(length, this._size - pos);
    let written = 0;
    for (const member of this.members) {
      if (remaining <= 0) break;
      if (pos >= member.end) continue;
      const within = Math.max(0, pos - member.start);
      const want = Math.min(remaining, member.end - pos);
      const n = member.stream.readAtInto
        ? await member.stream.readAtInto(dst, dstOffset + written, within, want)
        : // Fallback for a member without the zero-alloc path.
          await member.stream.readAt(within, want).then((buf) => {
            buf.copy(dst, dstOffset + written, 0, Math.min(buf.length, want));
            return Math.min(buf.length, want);
          });
      if (n <= 0) break;
      written += n;
      pos += n;
      remaining -= n;
    }
    return written;
  }

  createReadStream(
    range?: { start?: number; end?: number },
    signal?: AbortSignal
  ): Readable {
    const start = Math.max(0, range?.start ?? 0);
    const end = Math.min(this._size, range?.end ?? this._size);
    return new ParallelRangeStream({
      readAtInto: (dst, dstOffset, offset, length, sig) =>
        this.readAtInto(dst, dstOffset, offset, length, sig),
      start,
      end,
      windowBytes: this.opts.windowBytes,
      concurrency: this.opts.concurrency,
      maxBufferedBytes: this.opts.prefetchWindows * this.opts.windowBytes,
      slotBank: this.opts.slotBank,
      signal,
    });
  }
}
