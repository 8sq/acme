/// <reference path="../src/rate-limit/globals.d.ts" />
import { beforeEach } from "vitest";
import { runtime } from "#runtime";

// A workerd setup file: fakes replace the bindings and count with no window.
// Counts restart in each test, so no test races the clock.
const bindings = runtime.env;
const counts = new Map<string, number>();

for (const { tiers } of Object.values(__ACME_RATE_LIMITS__)) {
  for (const { binding, limit } of Object.values(tiers)) {
    const fake = {
      limit: ({ key }: { key: string }) => {
        const countKey = `${binding}:${key}`;
        const count = counts.get(countKey) ?? 0;
        const success = count < limit;
        if (success) counts.set(countKey, count + 1);
        return Promise.resolve({ success });
      },
    };
    bindings[binding] = fake;
  }
}
bindings.ACME_WORKER_NAME ??= "test";

// oxlint-disable-next-line vitest/require-top-level-describe -- every test's
beforeEach(() => {
  counts.clear();
});
