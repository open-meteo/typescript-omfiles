import type { OffsetSize } from "../types";

export interface ReadIoOptions {
  signal?: AbortSignal;
  ioSizeMax: number;
  prefetchConcurrency: number;
}

export type PrefetchTask = () => Promise<void>;

export interface OmFileReaderBackend {
  /**
   * Get bytes from the backend at the specified offset and size
   * @param offset The offset in bytes from the start of the file
   * @param size The number of bytes to read
   * @param signal Optional AbortSignal to cancel the operation
   * @param ioSizeMax Maximum bytes to combine when batching cache misses
   */
  getBytes(offset: number, size: number, signal?: AbortSignal, ioSizeMax?: number): Promise<Uint8Array>;

  /** Borrow a resident range for immediate use, or return undefined to fall back to getBytes. */
  getCachedBytes?(offset: number, size: number): Uint8Array | undefined;

  /** Borrow a resident multi-block range in file order for immediate copying. */
  getCachedBlocks?(offset: number, size: number): Uint8Array[] | undefined;

  /** A hint to skip speculative prefetch, including ranges spanning multiple blocks. */
  isCached?(offset: number, size: number): boolean;

  /** Optionally plan all ranges together to merge adjacent cache misses. */
  collectPrefetchRanges?(ranges: OffsetSize[], options: ReadIoOptions): Promise<PrefetchTask[]>;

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
