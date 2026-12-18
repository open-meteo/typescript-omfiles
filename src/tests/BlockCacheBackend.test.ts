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
    const tasks = await cached.collectPrefetchTasks(3, 16);
    await Promise.all(tasks.map((task) => task()));
    expect(cached.isCached(3, 16)).toBe(true);
    expect(cached.isCached(2, 17)).toBe(false);
    expect(cached.isCached(3, 17)).toBe(false);
    expect(await cached.getBytes(1, 32)).toEqual(bytes.slice(1, 33));
  });

  it("schedules only missing blocks once per operation, even for overlapping ranges", async () => {
    const { backend, cached } = makeBackend();
    const seen = new Set<number>();
    const tasks = await cached.collectPrefetchTasks(8, 24, undefined, seen);
    expect(tasks).toHaveLength(2);
    expect(await cached.collectPrefetchTasks(16, 17, undefined, seen)).toHaveLength(1);
    expect(cached.isCached(8, 24)).toBe(false);
    const warm = Promise.all(tasks.map((task) => task()));
    await flushMicrotasks();
    expect(backend.calls).toHaveLength(2);
    for (const call of backend.calls) call.resolve(new Uint8Array(call.size));
    await warm;
    expect(cached.isCached(8, 24)).toBe(true);
    expect(cached.isCached(8, 25)).toBe(false);
    expect(await cached.collectPrefetchTasks(8, 25)).toHaveLength(1);
  });

  it("keeps requested blocks resident when prefetch fills the cache", async () => {
    const cached = BlockCacheBackend.withBigIntKeys(new FileBackend(new Uint8Array(48)), new LruBlockCache(16, 2), 0n);
    await cached.getBytes(32, 16);
    await cached.getBytes(0, 16);

    const tasks = await cached.collectPrefetchTasks(16, 32);
    await Promise.all(tasks.map((task) => task()));
    expect(cached.isCached(16, 32)).toBe(true);
    expect(cached.isCached(0, 16)).toBe(false);
  });

  it("schedules a previously cached block if it was evicted during prefetch planning", async () => {
    const cached = BlockCacheBackend.withBigIntKeys(new FileBackend(new Uint8Array(64)), new LruBlockCache(16, 2), 0n);
    const seen = new Set<number>();
    await cached.getBytes(48, 16);
    expect(await cached.collectPrefetchTasks(48, 16, undefined, seen)).toHaveLength(0);

    await cached.getBytes(0, 32);
    const tasks = await cached.collectPrefetchTasks(32, 32, undefined, seen);
    await Promise.all(tasks.map((task) => task()));
    expect(cached.isCached(32, 32)).toBe(true);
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
