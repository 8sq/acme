export interface Hit {
  allowed: boolean;
  // Seconds until the window ends, 0 when allowed.
  retryAfter: number;
}

// A refused hit does not count.
export interface RateLimitStore {
  hit: (key: string, limit: number, periodSeconds: number) => Promise<Hit>;
}

export class StoreFullError extends Error {
  public constructor(maxEntries: number) {
    super(`the rate limit store holds its ${maxEntries} keys`);
    this.name = "StoreFullError";
  }
}

interface Window {
  index: number;
  counts: Map<string, number>;
}

export interface MemoryStoreOptions {
  maxEntries: number;
  now?: () => number;
}

// One map per period, dropped whole once its window ends: no timer to stop.
export const createMemoryStore = ({
  maxEntries,
  now = () => Date.now(),
}: MemoryStoreOptions): RateLimitStore => {
  const windows = new Map<number, Window>();
  let size = 0;

  const getWindow = (periodMs: number, time: number) => {
    for (const [period, window] of windows) {
      // `!==`: a clock set back starts a new window too.
      if (window.index !== Math.floor(time / period)) {
        size -= window.counts.size;
        windows.delete(period);
      }
    }

    const index = Math.floor(time / periodMs);
    const window = windows.get(periodMs) ?? {
      index,
      counts: new Map<string, number>(),
    };
    windows.set(periodMs, window);
    return window;
  };

  const hit = (key: string, limit: number, periodSeconds: number) => {
    const periodMs = periodSeconds * 1000;
    const time = now();
    const { index, counts } = getWindow(periodMs, time);
    const count = counts.get(key);
    // Evicting a live counter would reset its limit.
    if (count === undefined && size >= maxEntries) {
      return Promise.reject(new StoreFullError(maxEntries));
    }

    if ((count ?? 0) >= limit) {
      const retryAfter = Math.ceil(((index + 1) * periodMs - time) / 1000);
      return Promise.resolve({ allowed: false, retryAfter });
    }

    if (count === undefined) size += 1;
    counts.set(key, (count ?? 0) + 1);
    return Promise.resolve({ allowed: true, retryAfter: 0 });
  };

  return { hit };
};
