import type { BlockFetch } from "./BlockCache";
import { throwIfAborted } from "./utils";

export type Schedule = (fetch: BlockFetch, signal: AbortSignal) => Promise<Uint8Array>;

/** Each scheduler owns its slots. A completed fetch hands its slot to the oldest waiter. */
export function createFetchLimiter(limit: number): Schedule {
  let active = 0;
  const waiting: (() => void)[] = [];

  return async (fetch, signal) => {
    if (active < limit) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      throwIfAborted(signal);
      return await fetch(signal);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
