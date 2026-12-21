import { vi } from "vitest";

/** Shared persistent store for tests that reopen the cache with cold memory. */
export function mockCacheStorage() {
  const stored = new Map<string, { request: Request; response: Response }>();
  const urlOf = (input: string | Request) => (typeof input === "string" ? input : input.url);
  const store = {
    match: (input: string | Request) => Promise.resolve(stored.get(urlOf(input))?.response.clone()),
    put: (input: string | Request, response: Response) => {
      const request = typeof input === "string" ? new Request(input) : input;
      stored.set(request.url, { request, response });
      return Promise.resolve();
    },
    keys: () => Promise.resolve(Array.from(stored.values(), (entry) => entry.request)),
    delete: (url: string) => Promise.resolve(stored.delete(url)),
  };
  vi.stubGlobal("caches", {
    open: () => Promise.resolve(store),
    delete: () => {
      stored.clear();
      return Promise.resolve(true);
    },
  });
}
