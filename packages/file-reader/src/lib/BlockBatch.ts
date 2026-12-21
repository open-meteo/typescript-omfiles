import type { BlockFetch } from "./BlockCache";
import type { OmFileReaderBackend } from "./backends/OmFileReaderBackend";
import { throwIfAborted } from "./utils";

type Schedule = (fetch: BlockFetch, signal: AbortSignal) => Promise<Uint8Array>;

interface Miss {
  start: number;
  end: number;
  signal: AbortSignal;
  resolve: (bytes: Uint8Array) => void;
  reject: (error: unknown) => void;
}

/** One read or prefetch task. Only calls made by the cache on actual misses enter the batch. */
export class BlockBatch {
  private readonly lookups: Promise<unknown>[] = [];
  private schedule: Schedule = (fetch, signal) => fetch(signal);
  private pending: Miss[] = [];

  constructor(
    private readonly backend: OmFileReaderBackend,
    private readonly ioSizeMax: number
  ) {}

  /** Browser cache lookups must finish before grouping misses. The concurrency limit applies to merged requests. */
  prepare(lookup: Promise<unknown>, schedule: Schedule) {
    this.lookups.push(lookup);
    this.schedule = schedule;
  }

  fetch(start: number, end: number): BlockFetch {
    const fetch = (signal: AbortSignal) =>
      new Promise<Uint8Array>((resolve, reject) => {
        if (!this.pending.length) {
          queueMicrotask(() => void this.flush());
        }
        this.pending.push({ start, end, signal, resolve, reject });
      });
    fetch.batch = this;
    return fetch;
  }

  private async flush() {
    if (this.lookups.length) await Promise.allSettled(this.lookups);
    const misses = this.pending;
    this.pending = [];
    misses.sort((a, b) => a.start - b.start);
    for (let i = 0; i < misses.length;) {
      const first = i++;
      while (
        i < misses.length &&
        misses[i].start === misses[i - 1].end &&
        misses[i].end - misses[first].start <= this.ioSizeMax
      ) {
        i++;
      }
      void this.read(misses.slice(first, i));
    }
  }

  private async read(blocks: Miss[]) {
    const start = blocks[0].start;
    const size = blocks[blocks.length - 1].end - start;
    const controller = new AbortController();
    const cancel = () => {
      if (blocks.every((block) => block.signal.aborted)) controller.abort();
    };
    for (const block of blocks) block.signal.addEventListener("abort", cancel);
    try {
      cancel();
      throwIfAborted(controller.signal);
      const bytes = await this.schedule((signal) => this.backend.getBytes(start, size, signal), controller.signal);
      if (bytes.length !== size) throw new Error("Incomplete block range");
      for (const block of blocks) {
        // Copy each block so evicting its neighbours releases their storage, even for Node Buffers.
        if (block.signal.aborted) {
          block.reject(block.signal.reason);
        } else if (blocks.length === 1) {
          block.resolve(bytes);
        } else {
          block.resolve(new Uint8Array(bytes.subarray(block.start - start, block.end - start)));
        }
      }
    } catch (error) {
      for (const block of blocks) block.reject(error);
    } finally {
      for (const block of blocks) block.signal.removeEventListener("abort", cancel);
    }
  }
}
