import { BlockBatch } from "../BlockBatch";
import type { OffsetSize } from "../types";
import { BlockCache } from "../BlockCache";
import { createLimiter, DEFAULT_IO_SIZE_MAX, throwIfAborted } from "../utils";
import type { OmFileReaderBackend, PrefetchTask, ReadIoOptions } from "./OmFileReaderBackend";

/**
 * Wraps a backend for caching blocks of data.
 */
export class BlockCacheBackend<K> implements OmFileReaderBackend {
  private readonly backend: OmFileReaderBackend;
  private readonly cache: BlockCache<K>;
  private readonly baseKey: K;
  private readonly keyBuilder: (baseKey: K, blockIdx: number) => K;
  private cachedCount: number | null;

  constructor(
    backend: OmFileReaderBackend,
    cache: BlockCache<K>,
    baseKey: K,
    keyBuilder: (baseKey: K, blockIdx: number) => K,
    fileSize: number | null = null
  ) {
    this.backend = backend;
    this.cache = cache;
    this.baseKey = baseKey;
    this.keyBuilder = keyBuilder;
    this.cachedCount = fileSize;
  }

  /**
   * Creates a BlockCacheBackend using bigint keys.
   */
  static withBigIntKeys(
    backend: OmFileReaderBackend,
    cache: BlockCache<bigint>,
    baseKey: bigint,
    fileSize?: number
  ): BlockCacheBackend<bigint> {
    return new BlockCacheBackend(backend, cache, baseKey, (base, blockIdx) => base + BigInt(blockIdx), fileSize);
  }

  /**
   * Creates a BlockCacheBackend using string keys.
   */
  static withStringKeys(
    backend: OmFileReaderBackend,
    cache: BlockCache<string>,
    baseKey: string,
    fileSize?: number
  ): BlockCacheBackend<string> {
    return new BlockCacheBackend(backend, cache, baseKey, (base, blockIdx) => `${base}/block/${blockIdx}`, fileSize);
  }

  /**
   * Generates a unique key for a specific block.
   */
  private getBlockKey(blockIdxFromEnd: number): K {
    return this.keyBuilder(this.baseKey, blockIdxFromEnd);
  }

  /**
   * Get the byte range for a block indexed from the end.
   * Block 0 = last blockSize bytes, Block 1 = previous blockSize bytes, etc.
   */
  private getBlockRange(blockIdxFromEnd: number, fileSize: number): { start: number; end: number } {
    const blockSize = this.cache.blockSize();
    const end = fileSize - blockIdxFromEnd * blockSize;
    const start = Math.max(0, end - blockSize);
    return { start, end };
  }

  /** Inclusive block indices, numbered backwards from the end of the file. */
  private blockIndices(offset: number, size: number, fileSize: number) {
    const blockSize = this.cache.blockSize();
    return {
      first: Math.floor((fileSize - offset - size) / blockSize),
      last: Math.floor((fileSize - offset - 1) / blockSize),
    };
  }

  async count(signal?: AbortSignal): Promise<number> {
    if (this.cachedCount !== null) {
      return this.cachedCount;
    }

    // check last block, which contains the trailer
    const key = this.getBlockKey(0);
    const cached = await this.cache.size(key);
    if (cached !== undefined) {
      this.cachedCount = cached;
      return cached;
    }

    // Fallback to regular count
    this.cachedCount = await this.backend.count(signal);
    return this.cachedCount;
  }

  /**
   * Reads one block through the cache, which cancels the fetch only once no
   * reader is waiting on it anymore: two variables read from the same file
   * share its index blocks, so one of them being abandoned must not fail the
   * other.
   */
  private getBlock(block: number, fileSize: number, signal?: AbortSignal, batch?: BlockBatch) {
    const { start, end } = this.getBlockRange(block, fileSize);
    const data = this.cache.get(
      this.getBlockKey(block),
      batch?.fetch(start, end) ?? ((fetchSignal) => this.backend.getBytes(start, end - start, fetchSignal)),
      fileSize,
      signal,
      batch
    );
    return { start, end, data };
  }

  async getBytes(
    offset: number,
    size: number,
    signal?: AbortSignal,
    ioSizeMax = DEFAULT_IO_SIZE_MAX
  ): Promise<Uint8Array> {
    throwIfAborted(signal);
    const fileSize = this.cachedCount ?? (await this.count(signal));

    const { first, last } = this.blockIndices(offset, size, fileSize);
    if (first === last) {
      const { start, data } = this.getBlock(first, fileSize, signal);
      return (await data).subarray(offset - start, offset - start + size);
    }

    const batch = new BlockBatch(this.backend, ioSizeMax, this.cache.limitNetwork);
    const output = new Uint8Array(size);
    const promises: Promise<void>[] = [];
    for (let block = first; block <= last; block++) {
      const { start, end, data } = this.getBlock(block, fileSize, signal, batch);
      promises.push(
        data.then((bytes) => {
          const from = Math.max(start, offset);
          const to = Math.min(end, offset + size);
          output.set(bytes.subarray(from - start, to - start), from - offset);
        })
      );
    }

    await Promise.all(promises);
    return output;
  }

  getCachedBytes(offset: number, size: number): Uint8Array | undefined {
    const fileSize = this.cachedCount;
    if (fileSize === null || !this.cache.getCached || offset < 0 || size <= 0 || offset + size > fileSize) return;
    const { first, last } = this.blockIndices(offset, size, fileSize);
    if (first !== last) return;
    const block = this.cache.getCached(this.getBlockKey(first));
    if (!block) return;
    const { start } = this.getBlockRange(first, fileSize);
    return block.subarray(offset - start, offset - start + size);
  }

  getCachedBlocks(offset: number, size: number): Uint8Array[] | undefined {
    const fileSize = this.cachedCount;
    if (fileSize === null || !this.cache.getCached || offset < 0 || size <= 0 || offset + size > fileSize) return;
    const { first, last } = this.blockIndices(offset, size, fileSize);
    if (first === last) return;
    const blocks: Uint8Array[] = [];
    // Blocks are numbered backwards from EOF.
    for (let block = last; block >= first; block--) {
      const bytes = this.cache.getCached(this.getBlockKey(block));
      if (!bytes) return;
      const { start, end } = this.getBlockRange(block, fileSize);
      if (bytes.length !== end - start) throw new Error("Cache returned an incomplete block");
      const from = Math.max(start, offset);
      const to = Math.min(end, offset + size);
      blocks.push(from === start && to === end ? bytes : bytes.subarray(from - start, to - start));
    }
    return blocks;
  }

  isCached(offset: number, size: number): boolean {
    const fileSize = this.cachedCount;
    if (fileSize === null || !this.cache.has) return false;
    const { first, last } = this.blockIndices(offset, size, fileSize);
    for (let block = first; block <= last; block++) {
      if (!this.cache.has(this.getBlockKey(block))) return false;
    }
    return true;
  }

  /** Plan across decoder ranges so their boundaries do not split contiguous reads. */
  async collectPrefetchRanges(
    ranges: OffsetSize[],
    { signal, ioSizeMax = DEFAULT_IO_SIZE_MAX, prefetchConcurrency }: Partial<ReadIoOptions> = {}
  ) {
    throwIfAborted(signal);
    const fileSize = this.cachedCount ?? (await this.count(signal));
    const seen = new Set<number>();
    const missing: number[] = [];
    for (const { offset, size } of ranges) {
      const { first, last } = this.blockIndices(offset, size, fileSize);
      for (let block = first; block <= last; block++) {
        if (seen.has(block) || this.cache.has?.(this.getBlockKey(block), true)) continue;
        seen.add(block);
        missing.push(block);
      }
    }

    // A planned range can split around persistent hits or blocks already in flight.
    // Share the request limit across all batches for this selection.
    const limitPrefetch = prefetchConcurrency === undefined ? undefined : createLimiter(prefetchConcurrency);
    const tasks: PrefetchTask[] = [];
    const limit = Math.max(1, Math.floor(ioSizeMax / this.cache.blockSize()));
    missing.sort((a, b) => b - a);
    for (let i = 0; i < missing.length;) {
      const first = i++;
      while (i < missing.length && i - first < limit && missing[i] === missing[i - 1] - 1) i++;
      const blocks = missing.slice(first, i);
      tasks.push(async () => {
        const batch = new BlockBatch(this.backend, ioSizeMax, this.cache.limitNetwork, limitPrefetch);
        await Promise.all(
          blocks.map((block) => {
            const { start, end } = this.getBlockRange(block, fileSize);
            return this.cache.prefetch(this.getBlockKey(block), batch.fetch(start, end), fileSize, signal, batch);
          })
        );
      });
    }
    return tasks;
  }

  async close(): Promise<void> {
    await this.backend.close();
  }
}
