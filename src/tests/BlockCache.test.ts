import { mockCacheStorage } from "./mockCacheStorage";
import { BlockCacheBackend } from "../lib/backends/BlockCacheBackend";
import { FileBackend } from "../lib/backends/FileBackend";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LruBlockCache } from "../lib/BlockCache";
import { BrowserBlockCache } from "../lib/BrowserBlockCache";

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const bytes = new Uint8Array([1, 2, 3]);

function controlledFetch() {
  const calls: {
    resolve: (data: Uint8Array) => void;
  }[] = [];
  // Keep downloads pending until the test releases a fetch slot.
  const fetch = vi.fn(
    () =>
      new Promise<Uint8Array>((resolve) => {
        calls.push({ resolve });
      })
  );
  return { calls, fetch };
}

describe("LruBlockCache", () => {
  it("sizes the default LRU by bytes and honours an explicit block count", async () => {
    const cache = new LruBlockCache(8 * 1024 * 1024);
    const explicit = new LruBlockCache(8 * 1024 * 1024, 3);
    for (const key of [0n, 1n, 2n]) {
      await cache.get(key, () => Promise.resolve(bytes));
      await explicit.get(key, () => Promise.resolve(bytes));
    }
    expect(cache.has(0n)).toBe(false);
    expect(cache.has(1n)).toBe(true);
    expect(explicit.has(0n)).toBe(true);
  });

  it("refreshes eviction order on a synchronous hit", async () => {
    const cache = new LruBlockCache(16, 2);
    const fetch = () => Promise.resolve(bytes);
    await cache.get(0n, fetch);
    await cache.get(1n, fetch);
    expect(cache.getCached(0n)).toBe(bytes);
    await cache.get(2n, fetch);
    expect(cache.has(0n)).toBe(true);
    expect(cache.has(1n)).toBe(false);
  });

  it("rejects an already aborted caller when the block is cached", async () => {
    const cache = new LruBlockCache();
    const fetch = vi.fn(() => Promise.resolve(bytes));
    await cache.get(0n, fetch);
    const controller = new AbortController();
    const reason = new Error("caller left");
    controller.abort(reason);

    await expect(cache.get(0n, fetch, undefined, controller.signal)).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(cache.get(0n, fetch)).resolves.toEqual(bytes);
  });
});

describe("BrowserBlockCache", () => {
  let cache: BrowserBlockCache;

  beforeEach(() => {
    mockCacheStorage();
    cache = new BrowserBlockCache();
  });

  afterEach(async () => {
    await cache.clear();
    vi.unstubAllGlobals();
  });

  it.each([0, -1, 0.5, NaN, Infinity])("rejects invalid block sizes and counts (%s)", (size) => {
    expect(() => new BrowserBlockCache({ blockSize: size })).toThrow(RangeError);
    expect(() => new LruBlockCache(size)).toThrow(RangeError);
    expect(() => new LruBlockCache(16, size)).toThrow(RangeError);
  });

  it("refreshes the memory lifetime on a hit and falls back to persistent storage after expiry", async () => {
    const ttl = 100;
    cache = new BrowserBlockCache({ memCacheTtlMs: ttl });
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(() => Promise.resolve(bytes));
      await cache.get("0", fetch);
      vi.advanceTimersByTime(ttl / 2);
      expect(cache.getCached("0")).toBe(bytes);
      vi.advanceTimersByTime(ttl / 2);
      expect(cache.has("0")).toBe(true);
      vi.advanceTimersByTime(ttl / 2);
      expect(cache.getCached("0")).toBeUndefined();
      expect(await cache.get("0", fetch)).toEqual(bytes);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an already aborted caller even when the block is in memory", async () => {
    const fetch = vi.fn(() => Promise.resolve(bytes));
    await cache.get("0", fetch);
    const controller = new AbortController();
    const reason = new Error("caller left");
    controller.abort(reason);

    await expect(cache.get("0", fetch, undefined, controller.signal)).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(cache.get("0", fetch)).resolves.toEqual(bytes);
  });

  it("merges misses on either side of a persistent hit under one fetch slot", async () => {
    const data = Uint8Array.from({ length: 80 }, (_, i) => i);
    const backend = new FileBackend(data);
    const fetch = vi.spyOn(backend, "getBytes");
    const options = { blockSize: 16, maxConcurrentFetches: 1 };
    const first = new BrowserBlockCache(options);
    await BlockCacheBackend.withStringKeys(backend, first, "file").getBytes(32, 16);
    fetch.mockClear();
    cache = new BrowserBlockCache(options);
    const reader = BlockCacheBackend.withStringKeys(backend, cache, "file");
    expect(await reader.getBytes(0, 80)).toEqual(data);
    expect(fetch.mock.calls.map(([offset, size]) => [offset, size])).toEqual([
      [0, 32],
      [48, 32],
    ]);
    fetch.mockClear();
    const smaller = new BrowserBlockCache({ blockSize: 8 });
    expect(await BlockCacheBackend.withStringKeys(backend, smaller, "file").getBytes(72, 8)).toEqual(data.slice(72));
    expect(fetch).toHaveBeenCalledTimes(1);
    await first.clear();
    await smaller.clear();
  });

  it.each([
    [1, 10],
    [2, 10],
    [4, 2],
  ])(
    "limits fragmented prefetch across batches to %i requests with a browser limit of %i",
    async (concurrency, maxConcurrentFetches) => {
      const data = Uint8Array.from({ length: 256 }, (_, i) => i);
      const backend = new FileBackend(data);
      const seed = new BrowserBlockCache({ blockSize: 16 });
      const first = BlockCacheBackend.withStringKeys(backend, seed, "file");
      for (let offset = 16; offset < data.length; offset += 32) await first.getBytes(offset, 16);

      // Reopen with cold memory. Each of the two planned ranges splits into four downloads.
      cache = new BrowserBlockCache({ blockSize: 16, maxConcurrentFetches });
      const reader = BlockCacheBackend.withStringKeys(backend, cache, "file");
      const tasks = await reader.collectPrefetchRanges([{ offset: 0, size: data.length }], {
        ioSizeMax: 128,
        prefetchConcurrency: concurrency,
      });
      expect(tasks).toHaveLength(2);
      let active = 0;
      let peak = 0;
      const fetch = vi.spyOn(backend, "getBytes").mockImplementation(async (offset, size) => {
        peak = Math.max(peak, ++active);
        await flush();
        active--;
        return data.slice(offset, offset + size);
      });
      await Promise.all(tasks.map((task) => task()));
      expect(fetch).toHaveBeenCalledTimes(8);
      expect(peak).toBe(Math.min(concurrency, maxConcurrentFetches));
      expect(await reader.getBytes(0, data.length)).toEqual(data);
      await seed.clear();
    }
  );

  it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid concurrency %s before queuing work", async (limit) => {
    expect(() => new BrowserBlockCache({ maxConcurrentFetches: limit })).toThrow(RangeError);
    const reader = BlockCacheBackend.withStringKeys(new FileBackend(bytes), cache, "file");
    await expect(
      reader.collectPrefetchRanges([{ offset: 0, size: 3 }], { ioSizeMax: 32, prefetchConcurrency: limit })
    ).rejects.toThrow(RangeError);
  });

  it("bounds persistent lookups without splitting a contiguous cold download", async () => {
    const store = await caches.open("om-file-cache");
    let active = 0,
      peak = 0;
    vi.spyOn(store, "match").mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await flush();
      active--;
      return undefined;
    });
    const data = new Uint8Array(1024);
    const backend = new FileBackend(data);
    const fetch = vi.spyOn(backend, "getBytes");
    cache = new BrowserBlockCache({ blockSize: 16 });
    const reader = BlockCacheBackend.withStringKeys(backend, cache, "file");
    expect(await reader.getBytes(0, 1024)).toEqual(data);
    expect(peak).toBe(16);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("drops cancelled edges and gaps before a shared range leaves the queue", async () => {
    const data = Uint8Array.from({ length: 96 }, (_, i) => i);
    const backend = new FileBackend(data);
    const download = vi.spyOn(backend, "getBytes");
    cache = new BrowserBlockCache({ blockSize: 16, maxConcurrentFetches: 1 });
    const reader = BlockCacheBackend.withStringKeys(backend, cache, "file");
    const { fetch, calls } = controlledFetch();
    const busy = cache.get("busy", fetch);
    await flush();
    const controller = new AbortController();
    const abandoned = reader.getBytes(0, 96, controller.signal);
    await flush();
    const left = reader.getBytes(16, 32);
    const right = reader.getBytes(64, 16);
    controller.abort();
    await expect(abandoned).rejects.toThrow();
    expect(download).not.toHaveBeenCalled();
    calls[0].resolve(bytes);
    await busy;
    expect(await left).toEqual(data.slice(16, 48));
    expect(await right).toEqual(data.slice(64, 80));
    expect(download.mock.calls.map(([offset, size]) => [offset, size])).toEqual([
      [16, 32],
      [64, 16],
    ]);
  });

  it("accounts for short blocks without opening responses for stats or eviction", async () => {
    const store = await caches.open("om-file-cache");
    const match = vi.spyOn(store, "match");
    cache = new BrowserBlockCache({ blockSize: 16, maxBytes: 35, evictionFraction: 0 });
    const reader = BlockCacheBackend.withStringKeys(new FileBackend(new Uint8Array(35)), cache, "file");
    await reader.getBytes(0, 35);
    await flush();
    expect(await cache.getStats()).toMatchObject({ persistentEntries: 3, persistentBytes: 35 });
    expect(match.mock.calls.every(([key]) => typeof key === "string")).toBe(true);
    match.mockClear();
    await cache.get("new", () => Promise.resolve(new Uint8Array(16)));
    await flush();
    const stats = await cache.getStats();
    expect(stats.persistentBytes).toBeLessThanOrEqual(35);
    expect(cache.has("new")).toBe(true);
    expect(match).toHaveBeenCalledTimes(1);
  });

  it("removes obsolete OM blocks on write and leaves unrelated cache entries alone", async () => {
    const store = await caches.open("om-file-cache");
    const old = "https://omfiles.local/cache/old";
    const other = "https://example.org/cache/other";
    await store.put(old, new Response(bytes));
    await store.put(other, new Response(bytes));
    await cache.get("new", () => Promise.resolve(bytes));
    await flush();
    expect(await store.match(old)).toBeUndefined();
    expect(await store.match(other)).toBeDefined();
    expect(await cache.getStats()).toMatchObject({ persistentEntries: 1, persistentBytes: bytes.length });
  });

  it("accounts for writes that finish while an earlier snapshot is pending", async () => {
    cache = new BrowserBlockCache({ maxBytes: 4, evictionFraction: 0 });
    const store = await caches.open("om-file-cache");
    const keys = store.keys.bind(store);
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(store, "keys").mockImplementationOnce(async () => {
      const snapshot = await keys();
      await paused;
      return snapshot;
    });
    await cache.get("old", () => Promise.resolve(bytes));
    await flush();
    await cache.get("new", () => Promise.resolve(bytes));
    await flush();
    release();
    await flush();
    expect((await cache.getStats()).persistentBytes).toBe(3);
    expect(cache.has("old")).toBe(false);
    expect(cache.has("new")).toBe(true);
  });

  it("skips a cancelled download waiting for a fetch slot", async () => {
    cache = new BrowserBlockCache({ maxConcurrentFetches: 1 });
    const { fetch, calls } = controlledFetch();
    const first = cache.get("0", fetch);
    const controller = new AbortController();
    const queued = cache.get("1", fetch, undefined, controller.signal);
    const rejected = expect(queued).rejects.toThrow();
    await flush();
    expect(calls).toHaveLength(1);
    controller.abort();
    await rejected;
    calls[0].resolve(bytes);
    await first;
    await flush();
    expect(calls).toHaveLength(1);
    const next = cache.get("2", fetch);
    await flush();
    expect(calls).toHaveLength(2);
    calls[1].resolve(bytes);
    await next;
  });
});
