import { describe, expect, it } from "vitest";
import { describeRateLimitStore } from "../testing/rate-limit-store.ts";
import { createMemoryStore, StoreFullError } from "./rate-limit-store.ts";

const createClockedStore = (maxEntries = 100) => {
  let time = 0;
  const store = createMemoryStore({ maxEntries, now: () => time });
  const setTime = (value: number) => {
    time = value;
  };
  return { store, setTime };
};

describeRateLimitStore("the memory store", () => createClockedStore());

describe("the memory store's limits", () => {
  it("refuses new keys when full, and keeps counting the others", async () => {
    const { store, setTime } = createClockedStore(2);
    setTime(0);
    await store.hit("first", 2, 60);
    await store.hit("second", 2, 60);
    const full = store.hit("third", 2, 60);
    const counted = [
      await store.hit("first", 2, 60),
      await store.hit("first", 2, 60),
    ];

    await expect(full).rejects.toThrow(StoreFullError);
    expect(counted.map(({ allowed }) => allowed)).toEqual([true, false]);
  });

  it("makes room once a window ends", async () => {
    const { store, setTime } = createClockedStore(2);
    setTime(0);
    await store.hit("first", 1, 10);
    await store.hit("second", 1, 60);
    setTime(10_000);
    const third = await store.hit("third", 1, 10);
    const fourth = store.hit("fourth", 1, 10);

    expect(third.allowed).toBe(true);
    await expect(fourth).rejects.toThrow(
      "the rate limit store holds its 2 keys",
    );
  });

  it("starts a new window when the clock is set back", async () => {
    const { store, setTime } = createClockedStore();
    setTime(600_000);
    await store.hit("key", 1, 60);
    setTime(60_000);

    expect(await store.hit("key", 1, 60)).toEqual({
      allowed: true,
      retryAfter: 0,
    });
  });
});
