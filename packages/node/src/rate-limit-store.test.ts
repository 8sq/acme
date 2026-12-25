import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeRateLimitStore } from "../testing/rate-limit-store.ts";
import { createMemoryStore } from "./rate-limit-store.ts";

const createClockedStore = (maxEntries = 100) => {
  let time = 0;
  const store = createMemoryStore({ maxEntries, now: () => time });
  const setTime = (value: number) => {
    time = value;
  };
  return { store, setTime };
};

describeRateLimitStore("the memory store", () => createClockedStore());

const fullMessage =
  "the rate limit store holds its 2 keys: new keys get a 503 until a window ends";

describe("the memory store's limits", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses new keys when full, and keeps counting the others", async () => {
    const { store, setTime } = createClockedStore(2);
    setTime(0);
    await store.hit("first", 2, 60);
    await store.hit("second", 2, 60);
    const full = await store.hit("third", 2, 60);
    const counted = [
      await store.hit("first", 2, 60),
      await store.hit("first", 2, 60),
    ];

    expect(full).toBeNull();
    expect(counted.map((hit) => hit?.allowed)).toEqual([true, false]);
  });

  it("makes room once a window ends", async () => {
    const { store, setTime } = createClockedStore(2);
    setTime(0);
    await store.hit("first", 1, 10);
    await store.hit("second", 1, 60);
    setTime(10_000);
    const third = await store.hit("third", 1, 10);
    const fourth = await store.hit("fourth", 1, 10);

    expect(third?.allowed).toBe(true);
    expect(fourth).toBeNull();
  });

  it("logs being full once, then again once a window freed keys", async () => {
    const { store, setTime } = createClockedStore(2);
    setTime(0);
    await store.hit("first", 1, 60);
    await store.hit("second", 1, 60);
    await store.hit("third", 1, 60);
    await store.hit("fourth", 1, 10);
    // The 10-second window that ends here held no key.
    setTime(10_000);
    await store.hit("fifth", 1, 10);

    expect(console.error).toHaveBeenCalledExactlyOnceWith(fullMessage);
    setTime(60_000);
    await store.hit("first", 1, 60);
    await store.hit("second", 1, 60);
    await store.hit("third", 1, 60);
    await store.hit("fourth", 1, 60);
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a shorter window ends", 60_000, 70_000],
    ["the clock is set back", 60_000, 0],
  ])("frees keys and logs again when %s", async (_name, before, after) => {
    const { store, setTime } = createClockedStore(2);
    setTime(before);
    await store.hit("first", 1, 60);
    await store.hit("second", 1, 10);
    await store.hit("third", 1, 10);
    expect(console.error).toHaveBeenCalledOnce();

    setTime(after);
    await store.hit("first", 1, 60);
    const freed = await store.hit("second", 1, 10);
    const full = await store.hit("third", 1, 10);

    expect(freed?.allowed).toBe(true);
    expect(full).toBeNull();
    expect(console.error).toHaveBeenCalledTimes(2);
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
