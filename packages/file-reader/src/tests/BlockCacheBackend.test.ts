import { describe, expect, it } from "vitest";
import { BlockCacheBackend } from "../lib/backends/BlockCacheBackend";
import { OmFileReaderBackend } from "../lib/backends/OmFileReaderBackend";
import { FileBackend } from "../lib/backends/FileBackend";
import { LruBlockCache } from "../lib/BlockCache";

/** Let every queued microtask run before asserting. */
const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Backend whose reads stay pending until the test settles them, exposing the
 * signal each one was issued under.
 */
class FakeBackend implements OmFileReaderBackend {
  readonly calls: {
    offset: number;
    size: number;
    signal: AbortSignal | undefined;
    resolve: (data: Uint8Array) => void;
    reject: (error: unknown) => void;
  }[] = [];

  constructor(private readonly fileSize: number) {}

  count(): Promise<number> {
    return Promise.resolve(this.fileSize);
  }

  getBytes(offset: number, size: number, signal?: AbortSignal): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      this.calls.push({ offset, size, signal, resolve, reject });
    });
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

const makeBackend = () => {
  const backend = new FakeBackend(64);
  const cache = new LruBlockCache(16, 8);
  return { backend, cached: BlockCacheBackend.withBigIntKeys(backend, cache, 0n) };
};

describe("BlockCacheBackend – shared block fetches", () => {
  it("uses the same file-relative boundaries for reads, residency and prefetch", async () => {
    const bytes = Uint8Array.from({ length: 35 }, (_, i) => i);
    const cached = BlockCacheBackend.withBigIntKeys(new FileBackend(bytes), new LruBlockCache(16), 0n);
    expect(cached.getCachedBytes(3, 16)).toBeUndefined();
    const tasks = await cached.collectPrefetchRanges([{ offset: 3, size: 16 }]);
    await Promise.all(tasks.map((task) => task()));
    expect(cached.isCached(3, 16)).toBe(true);
    expect(cached.isCached(2, 17)).toBe(false);
    expect(cached.getCachedBytes(2, 17)).toBeUndefined();
    expect(cached.isCached(3, 17)).toBe(false);
    expect(cached.getCachedBytes(3, 16)).toEqual(bytes.slice(3, 19));
    expect(cached.getCachedBytes(0, 3)).toBeUndefined();
    expect(await cached.getBytes(1, 32)).toEqual(bytes.slice(1, 33));
    expect(cached.getCachedBytes(1, 2)).toEqual(bytes.slice(1, 3));
    expect(cached.getCachedBytes(2, 2)).toEqual([bytes.slice(2, 3), bytes.slice(3, 4)]);
    expect(cached.getCachedBytes(1, 32)).toEqual([bytes.slice(1, 3), bytes.slice(3, 19), bytes.slice(19, 33)]);
  });

  it("falls back on a missing middle block and rejects an incomplete one", async () => {
    const cache = new LruBlockCache(16);
    const cached = BlockCacheBackend.withBigIntKeys(new FileBackend(new Uint8Array(48)), cache, 0n);
    await cached.getBytes(0, 16);
    await cached.getBytes(32, 16);
    expect(cached.getCachedBytes(0, 48)).toBeUndefined();

    await cache.get(1n, () => Promise.resolve(new Uint8Array(15)));
    expect(() => cached.getCachedBytes(0, 48)).toThrow(/incomplete block/);
  });

  it("schedules only missing blocks once per operation, even for overlapping ranges", async () => {
    const { backend, cached } = makeBackend();
    const tasks = await cached.collectPrefetchRanges([
      { offset: 8, size: 24 },
      { offset: 16, size: 16 },
    ]);
    expect(tasks).toHaveLength(1);
    expect(cached.isCached(8, 24)).toBe(false);
    const warm = Promise.all(tasks.map((task) => task()));
    await flushMicrotasks();
    expect(backend.calls).toHaveLength(1);
    for (const call of backend.calls) call.resolve(new Uint8Array(call.size));
    await warm;
    expect(cached.isCached(8, 24)).toBe(true);
    expect(cached.isCached(8, 25)).toBe(false);
    expect(await cached.collectPrefetchRanges([{ offset: 8, size: 25 }])).toHaveLength(1);
  });

  it("keeps requested blocks resident when prefetch fills the cache", async () => {
    const cached = BlockCacheBackend.withBigIntKeys(new FileBackend(new Uint8Array(48)), new LruBlockCache(16, 2), 0n);
    await cached.getBytes(32, 16);
    await cached.getBytes(0, 16);

    const tasks = await cached.collectPrefetchRanges([{ offset: 16, size: 32 }]);
    await Promise.all(tasks.map((task) => task()));
    expect(cached.isCached(16, 32)).toBe(true);
    expect(cached.isCached(0, 16)).toBe(false);
  });

  it("schedules a previously cached block after eviction", async () => {
    const cached = BlockCacheBackend.withBigIntKeys(new FileBackend(new Uint8Array(64)), new LruBlockCache(16, 2), 0n);
    await cached.getBytes(48, 16);
    expect(await cached.collectPrefetchRanges([{ offset: 48, size: 16 }])).toHaveLength(0);

    await cached.getBytes(0, 32);
    const tasks = await cached.collectPrefetchRanges([{ offset: 32, size: 32 }]);
    await Promise.all(tasks.map((task) => task()));
    expect(cached.isCached(32, 32)).toBe(true);
  });

  it("joins adjacent decoder ranges without reading gaps or retaining the whole response", async () => {
    const { backend, cached } = makeBackend();
    const tasks = await cached.collectPrefetchRanges([
      { offset: 48, size: 2 },
      { offset: 5, size: 4 },
      { offset: 18, size: 3 },
    ]);
    const warm = Promise.all(tasks.map((task) => task()));
    await flushMicrotasks();
    expect(backend.calls.map(({ offset, size }) => [offset, size])).toEqual([
      [0, 32],
      [48, 16],
    ]);
    for (const call of backend.calls)
      call.resolve(Buffer.from(Array.from({ length: call.size }, (_, i) => call.offset + i)));
    await warm;
    expect((await cached.getBytes(17, 1)).buffer.byteLength).toBe(16);
    expect(await cached.getBytes(14, 4)).toEqual(Uint8Array.of(14, 15, 16, 17));
    expect(cached.isCached(32, 16)).toBe(false);
  });

  it("limits the range size and handles a short block at the start of the file", async () => {
    const limit = 1024 * 1024;
    const backend = new FakeBackend(limit + 3);
    const cached = BlockCacheBackend.withBigIntKeys(backend, new LruBlockCache(32 * 1024), 0n);
    const read = cached.getBytes(1, limit + 2);
    await flushMicrotasks();
    expect(backend.calls).toHaveLength(2);
    for (const call of backend.calls) {
      expect(call.size).toBeLessThanOrEqual(limit);
      call.resolve(new Uint8Array(call.size).fill(call.offset === 0 ? 1 : 2));
    }
    const result = await read;
    expect(result[0]).toBe(1);
    expect(result[limit + 1]).toBe(2);
  });

  it("keeps a merged download alive for a reader of just one block", async () => {
    const { backend, cached } = makeBackend();
    const controller = new AbortController();
    const read = cached.getBytes(0, 48, controller.signal);
    await flushMicrotasks();
    const other = cached.getBytes(17, 4);
    controller.abort();
    await expect(read).rejects.toThrow();
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0].signal?.aborted).toBe(false);
    backend.calls[0].resolve(Uint8Array.from({ length: 48 }, (_, i) => i));
    expect(await other).toEqual(Uint8Array.of(17, 18, 19, 20));
  });

  it("cancels the merged request when all readers leave and allows a retry", async () => {
    const { backend, cached } = makeBackend();
    const controller = new AbortController();
    const read = cached.getBytes(0, 48, controller.signal);
    await flushMicrotasks();
    controller.abort();
    await expect(read).rejects.toThrow();
    await flushMicrotasks();
    expect(backend.calls[0].signal?.aborted).toBe(true);
    backend.calls[0].reject(new Error("cancelled"));
    const retry = cached.getBytes(0, 48);
    await flushMicrotasks();
    backend.calls[1].resolve(new Uint8Array(48));
    await expect(retry).resolves.toHaveLength(48);
  });

  it("skips a queued prefetch after cancellation while a shared download finishes", async () => {
    const { backend, cached } = makeBackend();
    const controller = new AbortController();
    const tasks = await cached.collectPrefetchRanges([{ offset: 0, size: 64 }], {
      signal: controller.signal,
      ioSizeMax: 32,
      prefetchConcurrency: 1,
    });
    const prefetch = Promise.all(tasks.map((task) => task()));
    await flushMicrotasks();
    expect(backend.calls).toHaveLength(1);
    const shared = cached.getBytes(0, 16);
    controller.abort();
    await prefetch;
    expect(backend.calls[0].signal?.aborted).toBe(false);
    backend.calls[0].resolve(new Uint8Array(32));
    await shared;
    await flushMicrotasks();
    expect(backend.calls).toHaveLength(1);
  });

  it("does not cache a truncated range", async () => {
    const { backend, cached } = makeBackend();
    const read = cached.getBytes(0, 32);
    await flushMicrotasks();
    backend.calls[0].resolve(new Uint8Array(31));
    await expect(read).rejects.toThrow("Incomplete block range");
    expect(cached.isCached(0, 16)).toBe(false);
  });

  it("deduplicates concurrent reads of the same block", async () => {
    const { backend, cached } = makeBackend();

    const first = cached.getBytes(0, 8);
    const second = cached.getBytes(0, 8);
    await flushMicrotasks();

    expect(backend.calls).toHaveLength(1);

    backend.calls[0].resolve(new Uint8Array(16).fill(7));
    await expect(first).resolves.toEqual(new Uint8Array(8).fill(7));
    await expect(second).resolves.toEqual(new Uint8Array(8).fill(7));
  });

  it("keeps a shared fetch alive while another reader still waits on it", async () => {
    const { backend, cached } = makeBackend();

    const abandoned = new AbortController();
    const wanted = new AbortController();

    const abandonedRead = cached.getBytes(0, 8, abandoned.signal);
    const wantedRead = cached.getBytes(0, 8, wanted.signal);
    await flushMicrotasks();
    expect(backend.calls).toHaveLength(1);

    // The reader that aborted is done at once, the fetch is not
    abandoned.abort();
    await expect(abandonedRead).rejects.toThrow();
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0].signal?.aborted).toBe(false);

    backend.calls[0].resolve(new Uint8Array(16).fill(3));
    await expect(wantedRead).resolves.toEqual(new Uint8Array(8).fill(3));
  });

  it("cancels the fetch once the last reader waiting on it aborts", async () => {
    const { backend, cached } = makeBackend();

    const first = new AbortController();
    const second = new AbortController();

    const firstRead = cached.getBytes(0, 8, first.signal);
    const secondRead = cached.getBytes(0, 8, second.signal);
    await flushMicrotasks();

    first.abort();
    await expect(firstRead).rejects.toThrow();
    expect(backend.calls[0].signal?.aborted).toBe(false);

    second.abort();
    await expect(secondRead).rejects.toThrow();
    expect(backend.calls[0].signal?.aborted).toBe(true);
    expect(backend.calls).toHaveLength(1);
  });

  it("starts a fresh fetch for a reader arriving after the shared one was cancelled", async () => {
    const { backend, cached } = makeBackend();

    const abandoned = new AbortController();
    const abandonedRead = cached.getBytes(0, 8, abandoned.signal);
    await flushMicrotasks();

    abandoned.abort();
    await expect(abandonedRead).rejects.toThrow();
    expect(backend.calls[0].signal?.aborted).toBe(true);

    // The cancelled fetch has not rejected yet; a reader arriving now asked
    // for data, not for an abort
    const lateRead = cached.getBytes(0, 8);
    await flushMicrotasks();
    expect(backend.calls).toHaveLength(2);
    expect(backend.calls[1].signal?.aborted).toBe(false);

    backend.calls[0].reject(new DOMException("Aborted", "AbortError"));
    backend.calls[1].resolve(new Uint8Array(16).fill(5));
    await expect(lateRead).resolves.toEqual(new Uint8Array(8).fill(5));
  });

  it("rejects at once when the caller's own signal is already aborted", async () => {
    const { backend, cached } = makeBackend();

    const controller = new AbortController();
    controller.abort();

    await expect(cached.getBytes(0, 8, controller.signal)).rejects.toThrow();
    expect(backend.calls).toHaveLength(0);
  });
});
