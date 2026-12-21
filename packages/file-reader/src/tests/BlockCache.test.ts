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
    const stored = new Map<string, Response>();
    vi.stubGlobal("caches", {
      open: () =>
        Promise.resolve({
          match: (url: string) => Promise.resolve(stored.get(url)?.clone()),
          put: (url: string, response: Response) => {
            stored.set(url, response);
            return Promise.resolve();
          },
          keys: () => Promise.resolve([]),
        }),
      delete: () => {
        stored.clear();
        return Promise.resolve(true);
      },
    });
    cache = new BrowserBlockCache();
  });

  afterEach(async () => {
    await cache.clear();
    vi.unstubAllGlobals();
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
      const tasks = await reader.collectPrefetchRanges([{ offset: 0, size: data.length }], undefined, 128, concurrency);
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
