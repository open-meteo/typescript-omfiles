import type { BlockFetch } from "./BlockCache";
import type { OmFileReaderBackend } from "./backends/OmFileReaderBackend";
import type { TaskLimiter } from "./utils";

const unlimited: TaskLimiter = (task) => task();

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
  private pending: Miss[] = [];

  constructor(
    private readonly backend: OmFileReaderBackend,
    private readonly ioSizeMax: number,
    private readonly limitNetwork: TaskLimiter = unlimited,
    private readonly limitPrefetch: TaskLimiter = unlimited
  ) {}

  waitFor(lookup: Promise<unknown>) {
    this.lookups.push(lookup);
  }

  fetch(start: number, end: number): BlockFetch {
    return (signal) =>
      new Promise<Uint8Array>((resolve, reject) => {
        if (!this.pending.length) {
          queueMicrotask(() => void this.flush());
        }
        this.pending.push({ start, end, signal, resolve, reject });
      });
  }

  private async flush() {
    if (this.lookups.length) await Promise.allSettled(this.lookups);
    const misses = this.pending;
    this.pending = [];
    misses.sort((a, b) => a.start - b.start);
    this.dispatch(misses);
  }

  private dispatch(misses: Miss[]) {
    for (const blocks of groupMisses(misses, this.ioSizeMax)) void this.download(blocks);
  }

  private async download(blocks: Miss[]) {
    const controller = new AbortController();
    const { signal } = controller;
    let remaining = blocks.length;
    const cancel = () => {
      if (--remaining === 0) controller.abort();
    };
    for (const block of blocks) block.signal.addEventListener("abort", cancel);
    try {
      const start = blocks[0].start;
      const size = blocks[blocks.length - 1].end - start;
      // Acquire the per-read slot first. If a reader left while queued,
      // release both slots before scheduling the surviving ranges.
      const fetch = () =>
        remaining === blocks.length ? this.backend.getBytes(start, size, signal) : Promise.resolve(undefined);
      const bytes = await this.limitPrefetch(() => this.limitNetwork(fetch, signal), signal);
      if (!bytes) return this.dispatch(blocks);
      if (bytes.length !== size) throw new Error("Incomplete block range");
      distribute(blocks, bytes, start);
    } catch (error) {
      for (const block of blocks) block.reject(error);
    } finally {
      for (const block of blocks) block.signal.removeEventListener("abort", cancel);
    }
  }
}

/** Input is sorted by file offset. Cancelled blocks break contiguous runs. */
function* groupMisses(misses: Miss[], limit: number) {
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
      misses[i].end - misses[first].start <= limit
    )
      i++;
    yield misses.slice(first, i);
  }
}

function distribute(blocks: Miss[], bytes: Uint8Array, start: number) {
  for (const block of blocks) {
    // A cached block should not retain the entire merged response.
    if (block.signal.aborted) block.reject(block.signal.reason);
    else if (blocks.length === 1) block.resolve(bytes);
    else block.resolve(new Uint8Array(bytes.subarray(block.start - start, block.end - start)));
  }
}
