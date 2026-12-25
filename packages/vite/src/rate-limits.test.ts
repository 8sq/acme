import { resolveRateLimits } from "@acme/shared/rate-limits";
import { describe, expect, it } from "vitest";
import {
  checkNamespaceIds,
  getNamespaceId,
  getRateLimitBindings,
} from "./rate-limits.ts";

const parts = ["ygoma", "search", "anonymous", "10", "60"];

describe("getNamespaceId", () => {
  it("gives the same id for the same parts, within the range", () => {
    const id = getNamespaceId(parts);

    expect(getNamespaceId([...parts])).toBe(id);
    expect(Number(id)).toBeGreaterThanOrEqual(1_000_000_000);
    expect(Number(id)).toBeLessThan(2_000_000_000);
  });

  it("changes with the Worker, budget, tier, limit and period", () => {
    const ids = parts.map((_part, index) => {
      return getNamespaceId(parts.with(index, `${parts[index]}x`));
    });

    expect(new Set([getNamespaceId(parts), ...ids]).size).toBe(6);
  });

  it("keeps parts apart, however they split", () => {
    expect(getNamespaceId(["ab", "c"])).not.toBe(getNamespaceId(["a", "bc"]));
  });
});

describe("getRateLimitBindings", () => {
  it("gives each tier of each budget its own binding", () => {
    const budgets = resolveRateLimits({
      search: {
        anonymous: { limit: 10, period: 60 },
        user: { limit: 60, period: 10 },
      },
    });
    const bindings = getRateLimitBindings(budgets, "ygoma");
    const search = bindings.filter(({ name }) => name.includes("SEARCH"));

    expect(search).toEqual([
      {
        name: "RATE_LIMIT_SEARCH_ANONYMOUS",
        namespace_id: getNamespaceId(parts),
        simple: { limit: 10, period: 60 },
      },
      {
        name: "RATE_LIMIT_SEARCH_USER",
        namespace_id: getNamespaceId(["ygoma", "search", "user", "60", "10"]),
        simple: { limit: 60, period: 10 },
      },
    ]);
    expect(bindings.map(({ name }) => name)).toContain(
      "RATE_LIMIT_AUTH_SIGN_UP",
    );
  });

  it("gives a preview other ids than production", () => {
    const budgets = resolveRateLimits();
    const ids = (worker: string) => {
      return getRateLimitBindings(budgets, worker).map(
        (entry) => entry.namespace_id,
      );
    };
    const production = new Set(ids("ygoma"));

    expect(ids("ygoma-pr-12").filter((id) => production.has(id))).toEqual([]);
  });
});

describe("checkNamespaceIds", () => {
  it("refuses two bindings with one id", () => {
    const simple = { limit: 1, period: 60 };
    const bindings = [
      { name: "RATE_LIMIT_A", namespace_id: "1000000001", simple },
      { name: "RATE_LIMIT_B", namespace_id: "1000000002", simple },
      { name: "RATE_LIMIT_C", namespace_id: "1000000001", simple },
    ];

    expect(() => {
      checkNamespaceIds(bindings);
    }).toThrow(
      "rate limits RATE_LIMIT_A and RATE_LIMIT_C got the same namespace id 1000000001: rename one",
    );
  });
});
