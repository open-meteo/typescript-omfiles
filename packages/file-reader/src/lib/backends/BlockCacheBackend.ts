import { BlockCache } from "../BlockCache";
import { throwIfAborted } from "../utils";
import { OmFileReaderBackend } from "./OmFileReaderBackend";

/**
 * Wraps a backend for caching blocks of data.
 */
export class BlockCacheBackend<K> implements OmFileReaderBackend {
  private readonly backend: OmFileReaderBackend;
  private readonly cache: BlockCache<K>;
  private readonly baseKey: K;
  private readonly keyBuilder: (baseKey: K, blockIdx: number) => K;
  private cachedCount: number | null = null;

  constructor(
    backend: OmFileReaderBackend,
    cache: BlockCache<K>,
    baseKey: K,
    keyBuilder: (baseKey: K, blockIdx: number) => K
  ) {
    this.backend = backend;
    this.cache = cache;
    this.baseKey = baseKey;
    this.keyBuilder = keyBuilder;
  }

  /**
   * Creates a BlockCacheBackend using bigint keys.
   */
  static withBigIntKeys(
    backend: OmFileReaderBackend,
    cache: BlockCache<bigint>,
    baseKey: bigint
  ): BlockCacheBackend<bigint> {
    return new BlockCacheBackend(backend, cache, baseKey, (base, blockIdx) => base + BigInt(blockIdx));
  }

  /**
   * Creates a BlockCacheBackend using string keys.
   */
  static withStringKeys(
    backend: OmFileReaderBackend,
    cache: BlockCache<string>,
    baseKey: string
  ): BlockCacheBackend<string> {
    return new BlockCacheBackend(backend, cache, baseKey, (base, blockIdx) => `${base}/block/${blockIdx}`);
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

  /**
   * Get the block index (from end) that contains a given offset.
   */
  private getBlockIdxFromEnd(offset: number, fileSize: number): number {
    const blockSize = this.cache.blockSize();
    // Distance from end of file to end of the byte at offset
    const distanceFromEnd = fileSize - offset - 1;
    return Math.floor(distanceFromEnd / blockSize);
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
  private getBlock(blockIdxFromEnd: number, fileSize: number, signal?: AbortSignal): Promise<Uint8Array> {
    const { start, end } = this.getBlockRange(blockIdxFromEnd, fileSize);
    const key = this.getBlockKey(blockIdxFromEnd);
    return this.cache.get(
      key,
      (fetchSignal) => this.backend.getBytes(start, end - start, fetchSignal),
      fileSize,
      signal
    );
  }

  async getBytes(offset: number, size: number, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal);
    const fileSize = this.cachedCount ?? (await this.count(signal));

    const startBlockFromEnd = this.getBlockIdxFromEnd(offset + size - 1, fileSize);
    const endBlockFromEnd = this.getBlockIdxFromEnd(offset, fileSize);

    // Single block fast path
    if (startBlockFromEnd === endBlockFromEnd) {
      const { start: blockStart } = this.getBlockRange(startBlockFromEnd, fileSize);
      const block = await this.getBlock(startBlockFromEnd, fileSize, signal);
      const blockOffset = offset - blockStart;
      return block.subarray(blockOffset, blockOffset + size);
    }

    // Multi-block path - iterate from lowest block index (closest to end) to highest
    const output = new Uint8Array(size);
    const promises: Promise<void>[] = [];

    for (let blockIdxFromEnd = startBlockFromEnd; blockIdxFromEnd <= endBlockFromEnd; blockIdxFromEnd++) {
      const { start: blockStart, end: blockEnd } = this.getBlockRange(blockIdxFromEnd, fileSize);

      promises.push(
        this.getBlock(blockIdxFromEnd, fileSize, signal).then((block) => {
          const srcStart = Math.max(offset, blockStart) - blockStart;
          const dstStart = Math.max(blockStart, offset) - offset;
          const len = Math.min(blockEnd - blockStart - srcStart, size - dstStart);
          output.set(block.subarray(srcStart, srcStart + len), dstStart);
        })
      );
    }

    await Promise.all(promises);
    return output;
  }

  isCached(offset: number, size: number): boolean {
    const fileSize = this.cachedCount;
    if (fileSize === null || !this.cache.has) return false;
    const first = this.getBlockIdxFromEnd(offset + size - 1, fileSize);
    const last = this.getBlockIdxFromEnd(offset, fileSize);
    for (let block = first; block <= last; block++) {
      if (!this.cache.has(this.getBlockKey(block))) return false;
    }
    return true;
  }

  /**
   * Collects block fetch tasks for a given range without executing them.
   * Returns an array of functions that, when called, will fetch and cache the block.
   */
  async collectPrefetchTasks(
    offset: number,
    size: number,
    signal?: AbortSignal,
    seen?: Set<number>
  ): Promise<(() => Promise<void>)[]> {
    throwIfAborted(signal);
    const fileSize = this.cachedCount ?? (await this.count(signal));
    const startBlockFromEnd = this.getBlockIdxFromEnd(offset + size - 1, fileSize);
    const endBlockFromEnd = this.getBlockIdxFromEnd(offset, fileSize);

    const tasks: (() => Promise<void>)[] = [];

    for (let block = startBlockFromEnd; block <= endBlockFromEnd; block++) {
      if (seen?.has(block)) continue;
      const key = this.getBlockKey(block);
      seen?.add(block);
      if (this.cache.has?.(key, true)) continue;
      const { start: blockStart, end: blockEnd } = this.getBlockRange(block, fileSize);
      tasks.push(async () => {
        await this.cache.prefetch(
          key,
          (fetchSignal) => this.backend.getBytes(blockStart, blockEnd - blockStart, fetchSignal),
          fileSize,
          signal
        );
      });
    }
    return tasks;
  }

  async close(): Promise<void> {
    await this.backend.close();
  }
}
