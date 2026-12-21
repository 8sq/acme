// oxlint-disable max-lines-per-function -- a describe() body groups its cases
import { describe, expect, it } from "vitest";
import type { RateLimitStore } from "../src/rate-limit-store.ts";

export interface StoreClock {
  store: RateLimitStore;
  // Milliseconds since the epoch.
  setTime: (time: number) => void;
}

// Another store, such as Redis, can run the same cases.
export const describeRateLimitStore = (
  name: string,
  createStore: () => StoreClock,
) => {
  // oxlint-disable-next-line vitest/valid-title -- each store names its own
  describe(name, () => {
    it("allows up to the limit, then refuses until the window ends", async () => {
      const { store, setTime } = createStore();
      setTime(60_000);
      const first = await store.hit("key", 2, 60);
      const second = await store.hit("key", 2, 60);
      setTime(75_500);
      const third = await store.hit("key", 2, 60);

      expect([first, second]).toEqual([
        { allowed: true, retryAfter: 0 },
        { allowed: true, retryAfter: 0 },
      ]);
      expect(third).toEqual({ allowed: false, retryAfter: 45 });
    });

    it("starts counting again in the next window", async () => {
      const { store, setTime } = createStore();
      setTime(10_000);
      await store.hit("key", 1, 10);
      const refused = await store.hit("key", 1, 10);
      setTime(20_000);
      const allowed = await store.hit("key", 1, 10);

      expect(refused).toEqual({ allowed: false, retryAfter: 10 });
      expect(allowed.allowed).toBe(true);
    });

    it("never counts a refused hit", async () => {
      const { store, setTime } = createStore();
      setTime(0);
      await store.hit("key", 1, 10);
      await store.hit("key", 1, 10);
      await store.hit("key", 1, 10);
      setTime(10_000);
      const results = [
        await store.hit("key", 1, 10),
        await store.hit("key", 1, 10),
      ];

      expect(results.map(({ allowed }) => allowed)).toEqual([true, false]);
    });

    it("counts each key and period apart", async () => {
      const { store, setTime } = createStore();
      setTime(0);
      await store.hit("first", 1, 60);
      const results = [
        await store.hit("second", 1, 60),
        await store.hit("first", 1, 10),
        await store.hit("first", 1, 60),
      ];

      expect(results.map(({ allowed }) => allowed)).toEqual([
        true,
        true,
        false,
      ]);
    });

    it("waits at least a second at a window's last moment", async () => {
      const { store, setTime } = createStore();
      setTime(9999);
      await store.hit("key", 1, 10);

      expect(await store.hit("key", 1, 10)).toEqual({
        allowed: false,
        retryAfter: 1,
      });
    });
  });
};
