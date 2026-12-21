import { resolveRateLimits } from "@acme/shared/rate-limits";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerConfig } from "./worker-config.ts";

type WorkerConfig = Parameters<ReturnType<typeof createWorkerConfig>>[0];

const configure = (config: object) => {
  const base = { name: "ygoma", compatibility_flags: [], ratelimits: [] };
  const customize = createWorkerConfig(["default"], resolveRateLimits());
  return customize({ ...base, ...config } as unknown as WorkerConfig);
};

describe("the Worker config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("names the databases, the rate limits and a var after the Worker", () => {
    vi.stubEnv("ACME_WORKER_NAME", "ygoma-pr-7");
    const config = configure({});

    expect(config.vars).toEqual({ ACME_WORKER_NAME: "ygoma-pr-7" });
    expect(config.d1_databases).toEqual([
      { binding: "DEFAULT_DB", database_name: "ygoma-pr-7-default" },
    ]);
    expect(config.ratelimits.length).toBeGreaterThan(0);
  });

  it("refuses rate limits written in wrangler.jsonc", () => {
    const ratelimits = [{ name: "MINE", namespace_id: "1", simple: {} }];

    expect(() => configure({ ratelimits })).toThrow(
      "declare rate limits in acme({ rateLimits }), not in wrangler.jsonc",
    );
  });

  it("needs a Worker name", () => {
    vi.stubEnv("ACME_WORKER_NAME", "");

    expect(() => configure({ name: undefined })).toThrow(
      "a workerd build needs a Worker name or ACME_WORKER_NAME",
    );
  });
});
