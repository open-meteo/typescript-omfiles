import type { BlockFetch } from "./BlockCache";
import type { OmFileReaderBackend } from "./backends/OmFileReaderBackend";
import type { Schedule } from "./utils";

const immediate: Schedule = (task) => task();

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
  private schedule: Schedule = immediate;
  private pending: Miss[] = [];

  constructor(
    private readonly backend: OmFileReaderBackend,
    private readonly ioSizeMax: number,
    private readonly schedulePrefetch: Schedule = immediate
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
    this.dispatch(misses);
  }

  private dispatch(misses: Miss[]) {
    for (let i = 0; i < misses.length;) {
      const first = i++;
      if (misses[first].signal.aborted) {
        misses[first].reject(misses[first].signal.reason);
        continue;
      }
      while (
        i < misses.length &&
        !misses[i].signal.aborted &&
        misses[i].start === misses[i - 1].end &&
        misses[i].end - misses[first].start <= this.ioSizeMax
      ) {
        i++;
      }
      void this.read(misses.slice(first, i));
    }
  }

  private async read(blocks: Miss[]) {
    const controller = new AbortController();
    const { signal } = controller;
    let remaining = blocks.length;
    const cancel = () => {
      if (--remaining === 0) controller.abort();
    };
    for (const block of blocks) block.signal.addEventListener("abort", cancel);
    try {
      const download = async () => {
        // A subscriber left while waiting for a slot. Replan around cancelled
        // blocks and release this slot before waiting for any new requests.
        if (remaining !== blocks.length) return this.dispatch(blocks);

        const start = blocks[0].start;
        const size = blocks[blocks.length - 1].end - start;
        const bytes = await this.backend.getBytes(start, size, signal);
        if (bytes.length !== size) throw new Error("Incomplete block range");
        for (const block of blocks) {
          // A cached block should not retain the entire merged response.
          if (block.signal.aborted) block.reject(block.signal.reason);
          else if (blocks.length === 1) block.resolve(bytes);
          else block.resolve(new Uint8Array(bytes.subarray(block.start - start, block.end - start)));
        }
      };
      // Acquire the per-read slot first so queued reads never hold a browser-wide slot.
      await this.schedulePrefetch(() => this.schedule(download, signal), signal);
    } catch (error) {
      for (const block of blocks) block.reject(error);
    } finally {
      for (const block of blocks) block.signal.removeEventListener("abort", cancel);
    }
  }
}
