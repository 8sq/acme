import { beforeEach, vi } from "vitest";

const counts = new Map<string, number>();

// A Node setup file: a fake store counting with no window, from zero in each
// test, so no test races the clock or another test's posts.
const hitRateLimit = (
  binding: string,
  key: string,
  limit: number,
  periodSeconds: number,
) => {
  const countKey = `${binding}:${key}`;
  const count = counts.get(countKey) ?? 0;
  const allowed = count < limit;
  if (allowed) counts.set(countKey, count + 1);
  const retryAfter = allowed ? 0 : periodSeconds;
  return Promise.resolve({ allowed, retryAfter });
};

vi.mock("#runtime/rate-limit", async (importOriginal) => {
  const runtime = await importOriginal<typeof import("#runtime/rate-limit")>();
  return { ...runtime, hitRateLimit: vi.fn(hitRateLimit) };
});

// oxlint-disable-next-line vitest/require-top-level-describe -- every test's
beforeEach(() => {
  counts.clear();
});
