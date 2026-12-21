import type { OffsetSize } from "../types";
export interface OmFileReaderBackend {
  /**
   * Get bytes from the backend at the specified offset and size
   * @param offset The offset in bytes from the start of the file
   * @param size The number of bytes to read
   * @param signal Optional AbortSignal to cancel the operation
   * @param ioSizeMax Maximum bytes to combine when batching cache misses
   */
  getBytes(offset: number, size: number, signal?: AbortSignal, ioSizeMax?: number): Promise<Uint8Array>;

  /** A hint to skip speculative prefetch. Reads still go through getBytes. */
  isCached?(offset: number, size: number): boolean;

  /**
   * Collects prefetch tasks for a given range without executing them.
   * Returns an array of functions that, when called, will fetch the data.
   * This allows the caller to control concurrency.
   * @param offset The offset in bytes from the start of the file
   * @param size The number of bytes to prefetch
   * @param signal Optional AbortSignal to cancel the operation
   * @param seen Blocks already scheduled for this prefetch operation
   */
  collectPrefetchTasks?(
    offset: number,
    size: number,
    signal?: AbortSignal,
    seen?: Set<number>
  ): Promise<(() => Promise<void>)[]>;

  /** Optionally plan all ranges together to merge adjacent cache misses. */
  collectPrefetchRanges?(
    ranges: OffsetSize[],
    signal?: AbortSignal,
    ioSizeMax?: number,
    concurrency?: number
  ): Promise<(() => Promise<void>)[]>;

  /**
   * Get the total size of the file in bytes
   * @param signal Optional AbortSignal to cancel the operation
   */
  count(signal?: AbortSignal): Promise<number>;

  /**
   * Close the backend and release any resources
   */
  close(): Promise<void>;
}
