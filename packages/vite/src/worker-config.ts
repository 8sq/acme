import { cloudflare, type PluginConfig } from "@cloudflare/vite-plugin";
import type { ResolvedRateLimits } from "@acme/shared/rate-limits";
import { getD1Databases } from "./d1.ts";
import { getRateLimitBindings } from "./rate-limits.ts";
import { getWorkerName, isWorkerd } from "./utils.ts";

type WorkerConfig = Parameters<
  Extract<PluginConfig["config"], (...args: never[]) => unknown>
>[0];

// `nodejs_compat` is for `node:crypto`.
export const createWorkerConfig =
  (names: readonly string[], budgets: ResolvedRateLimits) =>
  (config: WorkerConfig) => {
    if (config.ratelimits.length > 0) {
      const message =
        "declare rate limits in acme({ rateLimits }), not in wrangler.jsonc";
      throw new Error(message);
    }

    // The plugin appends these flags to the app's, so skip one already there.
    const compatibilityFlags = config.compatibility_flags.includes(
      "nodejs_compat",
    )
      ? []
      : ["nodejs_compat"];
    const worker = getWorkerName(config.name ?? "");
    const d1Databases = getD1Databases(names, worker);
    return {
      compatibility_flags: compatibilityFlags,
      ...(d1Databases.length > 0 && { d1_databases: d1Databases }),
      ratelimits: getRateLimitBindings(budgets, worker),
      // The deploy checks this var; rate limit keys start with its value.
      vars: { ACME_WORKER_NAME: worker },
    };
  };

export const createCloudflarePlugins = (
  names: readonly string[],
  budgets: ResolvedRateLimits,
) => {
  if (!isWorkerd) return [];

  const config = createWorkerConfig(names, budgets);
  return cloudflare({ viteEnvironment: { name: "ssr" }, config });
};
