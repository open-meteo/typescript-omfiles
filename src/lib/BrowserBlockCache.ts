import { BlockCache, BlockFetch, type BlockLookups, DEFAULT_BLOCK_SIZE } from "./BlockCache";
import { InflightFetches } from "./InflightFetches";
import { createLimiter, type TaskLimiter, throwIfAborted, validatePositiveInteger } from "./utils";

const CACHE_PREFIX = "https://omfiles.local/cache/";

/** Summary statistics for the cache */
export interface CacheStats {
  /** Total entries in persistent cache */
  persistentEntries: number;
  /** Total bytes in persistent cache */
  persistentBytes: number;
  /** Entries currently in memory */
  memoryEntries: number;
  /** Bytes currently in memory */
  memoryBytes: number;
  /** Currently pending fetches */
  inflightCount: number;
  /** Maximum allowed bytes */
  maxBytes: number;
  /** Block size */
  blockSize: number;
}

/** Information about a cached entry */
export interface CacheEntryInfo {
  url: string;
  size: number;
  createdAt?: number;
}

export interface BrowserBlockCacheOptions {
  blockSize?: number;
  cacheName?: string;
  /** Time in ms before an unused block is evicted from in-memory cache. Default: 1000 */
  memCacheTtlMs?: number;
  /** Maximum total size in bytes for persistent cache. Default: 1GB */
  maxBytes?: number;
  /** When evicting, remove this fraction of maxBytes to avoid frequent evictions. Default: 0.1 */
  evictionFraction?: number;

  /** Maximum concurrent network requests across the cache. Must be a positive integer. Defaults to 10.
   * Browser storage lookups have a separate concurrency limit.
   */
  maxConcurrentFetches?: number;
}

/**
 * A BlockCache implementation that uses the browser's Cache API.
 *
 * Features:
 * - Fast in-memory layer for recently accessed blocks
 * - Size-based eviction with configurable limits
 * - Metadata stored in response headers (no separate metadata cache)
 */
export class BrowserBlockCache implements BlockCache<string> {
  readonly keyKind = "string";
  private readonly _blockSize: number;
  private readonly cacheName: string;
  private readonly inflight = new InflightFetches<string>();

  /** In-memory cache for fast repeated access */
  private readonly memCache = new Map<string, Uint8Array>();
  /** Timers for automatic memory eviction */
  private readonly evictionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Time in ms before an unused entry is evicted from memory */
  private readonly memCacheTtlMs: number;

  /** Maximum total bytes for persistent storage */
  private readonly maxBytes: number;
  /** Fraction of cache to clear during eviction */
  private readonly evictionFraction: number;

  private checkingSize = false;
  private bytesWrittenDuringCheck = 0;

  /** Cached reference to the opened Cache object */
  private cachePromise: Promise<Cache> | null = null;

  readonly limitNetwork: TaskLimiter;
  // Limit Cache API work independently so a large prefetch cannot flood the browser.
  private readonly limitCacheLookup = createLimiter(16);

  constructor(options: BrowserBlockCacheOptions = {}) {
    // Guard early to make misuse in SSR or non-Cache environments immediate and clear
    if (typeof caches === "undefined") {
      throw new Error(
        "BrowserBlockCache is browser-only. Import it dynamically in the client (e.g. inside onMount())."
      );
    }
    this._blockSize = options.blockSize ?? DEFAULT_BLOCK_SIZE;
    validatePositiveInteger(this._blockSize, "Block size");
    this.cacheName = options.cacheName ?? "om-file-cache";
    this.memCacheTtlMs = options.memCacheTtlMs ?? 1000;
    this.maxBytes = options.maxBytes ?? 1024 * 1024 * 1024; // 1GB default
    this.evictionFraction = options.evictionFraction ?? 0.1;
    this.limitNetwork = createLimiter(options.maxConcurrentFetches ?? 10);
  }

  has(key: string, refresh = false): boolean {
    return refresh ? this.getCached(key) !== undefined : this.memCache.has(this.resolveUrl(key));
  }

  getCached(key: string): Uint8Array | undefined {
    return this.getMemoryBlock(this.resolveUrl(key));
  }

  private getMemoryBlock(url: string): Uint8Array | undefined {
    const data = this.memCache.get(url);
    if (data) this.refreshEvictionTimer(url);
    return data;
  }

  blockSize(): number {
    return this._blockSize;
  }

  async size(key: string): Promise<number | undefined> {
    const cache = await this.getCache();
    if (cache) {
      const url = this.resolveUrl(key);
      const fileSize = (await this.limitCacheLookup(() => cache.match(url)))?.headers.get("X-Om-File-Size");
      if (fileSize) {
        return parseInt(fileSize, 10);
      }
    }
    return undefined;
  }

  /**
   * Resolves a BlockKey into a URL string for the Cache API.
   */
  private resolveUrl(key: string): string {
    const encodedKey = encodeURIComponent(key);
    // A block index refers to different bytes for each block size.
    return `${CACHE_PREFIX}${this._blockSize}/${encodedKey}`;
  }

  /** Opens the cache once and reuses the reference */
  private async getCache(): Promise<Cache | null> {
    if (typeof caches === "undefined") return null;

    this.cachePromise ??= caches.open(this.cacheName);
    return this.cachePromise;
  }

  private async scanCache(cache: Cache, cleanup = false) {
    const entries: CacheEntryInfo[] = [];
    let totalBytes = 0;
    for (const { url, headers } of await cache.keys()) {
      if (!url.startsWith(CACHE_PREFIX)) continue;
      const length = headers.get("X-Om-Block-Size");
      if (length === null) {
        // Older OM blocks have no request metadata and use incompatible keys.
        if (cleanup) await cache.delete(url);
        continue;
      }
      const size = Number(length);
      totalBytes += size;
      entries.push({ url, size, createdAt: Number(headers.get("X-Om-Created-At")) });
    }
    return { totalBytes, entries };
  }

  private async evictIfNeeded(cache: Cache, written: number): Promise<void> {
    if (this.checkingSize) {
      this.bytesWrittenDuringCheck += written;
      return;
    }
    this.checkingSize = true;
    try {
      // A write can finish after keys() took its snapshot. Only recheck if those
      // writes could push the cache over its budget.
      let currentBytes: number;
      do {
        this.bytesWrittenDuringCheck = 0;
        currentBytes = await this.trimCache(cache);
      } while (this.bytesWrittenDuringCheck > 0 && currentBytes + this.bytesWrittenDuringCheck > this.maxBytes);
    } finally {
      this.checkingSize = false;
    }
  }

  private async trimCache(cache: Cache): Promise<number> {
    const { totalBytes, entries } = await this.scanCache(cache, true);
    if (totalBytes <= this.maxBytes) return totalBytes;

    let currentBytes = totalBytes;
    const target = this.maxBytes * (1 - this.evictionFraction);
    entries.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    for (const entry of entries) {
      if (currentBytes <= target) break;
      await cache.delete(entry.url);
      currentBytes -= entry.size;
      this.memCache.delete(entry.url);
      clearTimeout(this.evictionTimers.get(entry.url));
      this.evictionTimers.delete(entry.url);
    }
    return currentBytes;
  }

  /**
   * Refreshes the memory eviction timer for a URL.
   */
  private refreshEvictionTimer(url: string): void {
    const existing = this.evictionTimers.get(url);
    if (existing) {
      clearTimeout(existing);
    }

    const timer = setTimeout(() => {
      this.memCache.delete(url);
      this.evictionTimers.delete(url);
    }, this.memCacheTtlMs);

    this.evictionTimers.set(url, timer);
  }

  /**
   * Stores data in the in-memory cache with automatic eviction.
   */
  private setMemCache(url: string, data: Uint8Array): void {
    this.memCache.set(url, data);
    this.refreshEvictionTimer(url);
  }

  async get(
    key: string,
    fetchFn: BlockFetch,
    fileSize?: number,
    signal?: AbortSignal,
    batch?: BlockLookups
  ): Promise<Uint8Array> {
    throwIfAborted(signal);
    const url = this.resolveUrl(key);

    const memCached = this.getMemoryBlock(url);
    if (memCached) return memCached;

    return this.inflight.get(
      url,
      async (fetchSignal) => {
        const cachePromise = this.getCache();
        const lookup = this.limitCacheLookup(async () => (await cachePromise)?.match(url), fetchSignal);
        batch?.waitFor(lookup);
        const cached = await lookup;
        if (cached) {
          const data = new Uint8Array(await cached.arrayBuffer());
          this.setMemCache(url, data);
          return data;
        }

        throwIfAborted(fetchSignal);
        const data = await (batch ? fetchFn(fetchSignal) : this.limitNetwork(() => fetchFn(fetchSignal), fetchSignal));
        const cache = await cachePromise;
        this.setMemCache(url, data);
        // Store in browser Cache API with metadata in headers
        if (cache) {
          const request = new Request(url, {
            headers: { "X-Om-Block-Size": String(data.byteLength), "X-Om-Created-At": Date.now().toString() },
          });
          const body =
            data.buffer instanceof ArrayBuffer && data.byteLength === data.buffer.byteLength
              ? data.buffer
              : new Uint8Array(data);
          const response = new Response(body, {
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": data.length.toString(),
              "X-Om-Block-Key": key.toString(),
            },
          });
          if (fileSize !== undefined) {
            response.headers.append("X-Om-File-Size", fileSize.toString());
          }
          cache
            .put(request, response)
            .then(() => this.evictIfNeeded(cache, data.byteLength))
            .catch((err) => {
              console.error(`Could not write to cache: ${err}`);
            });
        }
        return data;
      },
      signal
    );
  }

  async prefetch(
    key: string,
    fetchFn: BlockFetch,
    fileSize?: number,
    signal?: AbortSignal,
    batch?: BlockLookups
  ): Promise<void> {
    await this.get(key, fetchFn, fileSize, signal, batch).catch(() => {
      // ignore errors during prefetch
    });
  }

  /**
   * Gets current cache statistics by scanning the Cache API.
   */
  async getStats(): Promise<CacheStats> {
    const cache = await this.getCache();
    const { totalBytes, entries } = cache ? await this.scanCache(cache) : { totalBytes: 0, entries: [] };

    let memoryBytes = 0;
    for (const data of this.memCache.values()) {
      memoryBytes += data.length;
    }

    return {
      persistentEntries: entries.length,
      persistentBytes: totalBytes,
      memoryEntries: this.memCache.size,
      memoryBytes,
      inflightCount: this.inflight.size,
      maxBytes: this.maxBytes,
      blockSize: this._blockSize,
    };
  }

  async clear(): Promise<void> {
    // Clear all memory eviction timers
    for (const timer of this.evictionTimers.values()) {
      clearTimeout(timer);
    }
    this.evictionTimers.clear();
    this.memCache.clear();
    this.inflight.clear();
    this.cachePromise = null;

    if (typeof caches !== "undefined") {
      await caches.delete(this.cacheName);
    }
  }
}
