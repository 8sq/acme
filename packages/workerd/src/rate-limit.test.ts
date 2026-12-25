import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkRateLimits,
  getClientAddress,
  getRateLimitScope,
  hitRateLimit,
} from "./rate-limit.ts";

const bindings = env as Record<string, unknown>;

const bindLimiter = (name: string, success: boolean) => {
  const limit = vi.fn(() => Promise.resolve({ success }));
  bindings[name] = { limit };
  return limit;
};

describe("the rate limit bindings", () => {
  afterEach(() => {
    for (const name of ["RATE_LIMIT_A", "RATE_LIMIT_B", "ACME_WORKER_NAME"]) {
      Reflect.deleteProperty(bindings, name);
    }
  });

  it("count a key on the named binding", async () => {
    const limit = bindLimiter("RATE_LIMIT_A", true);

    expect(await hitRateLimit("RATE_LIMIT_A", "key", 5, 60)).toEqual({
      allowed: true,
      retryAfter: 0,
    });
    expect(limit).toHaveBeenCalledWith({ key: "key" });
  });

  it("tell a refused client to wait the whole period", async () => {
    bindLimiter("RATE_LIMIT_A", false);

    expect(await hitRateLimit("RATE_LIMIT_A", "key", 5, 10)).toEqual({
      allowed: false,
      retryAfter: 10,
    });
  });

  it("throw for a binding that is missing", async () => {
    await expect(hitRateLimit("RATE_LIMIT_A", "key", 5, 60)).rejects.toThrow(
      "no rate limit binding named RATE_LIMIT_A",
    );
  });

  it("are checked without counting anything", () => {
    bindings.ACME_WORKER_NAME = "app";
    const limits = [
      bindLimiter("RATE_LIMIT_A", true),
      bindLimiter("RATE_LIMIT_B", true),
    ];
    const check = () => {
      checkRateLimits(["RATE_LIMIT_A", "RATE_LIMIT_B"]);
    };

    expect(check).not.toThrow();
    expect(limits.flatMap((limit) => limit.mock.calls)).toEqual([]);
  });

  it("fail the check when one is missing", () => {
    bindings.ACME_WORKER_NAME = "app";
    bindLimiter("RATE_LIMIT_A", true);

    expect(() => {
      checkRateLimits(["RATE_LIMIT_A", "RATE_LIMIT_B"]);
    }).toThrow("no rate limit binding named RATE_LIMIT_B");
  });

  it("fail the check without the Worker name the build stamps", () => {
    bindLimiter("RATE_LIMIT_A", true);

    expect(() => {
      checkRateLimits(["RATE_LIMIT_A"]);
    }).toThrow("no ACME_WORKER_NAME var: build with @acme/vite");
  });

  it("start keys with the Worker name", () => {
    bindings.ACME_WORKER_NAME = "app-pr-12";

    expect(getRateLimitScope()).toBe("app-pr-12");
  });
});

describe("the client address", () => {
  const getAddress = (headers: Record<string, string>) => {
    return getClientAddress(new Request("https://app.test/", { headers }));
  };

  it("is CF-Connecting-IP, never X-Forwarded-For", () => {
    const headers = {
      "CF-Connecting-IP": "203.0.113.7",
      "X-Forwarded-For": "9.9.9.9",
    };

    expect(getAddress(headers)).toBe("203.0.113.7");
  });

  it("counts IPv6 by its /64", () => {
    expect(getAddress({ "CF-Connecting-IP": "2001:db8:1:2::3" })).toBe(
      "2001:db8:1:2::/64",
    );
  });

  it("is null without the header, unknown when it is not an address", () => {
    expect(getAddress({ "X-Forwarded-For": "9.9.9.9" })).toBeNull();
    expect(getAddress({ "CF-Connecting-IP": "nonsense" })).toBe("unknown");
  });
});
