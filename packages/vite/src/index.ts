import { reactRouter } from "@react-router/dev/vite";
import type { PluginOption } from "vite";
import { checkDatabaseNames, createDatabasesPlugin } from "./databases.ts";
import { createIdentityPlugin } from "./identity.ts";
import { createMigratePlugin } from "./migrate.ts";
import {
  createRateLimitsPlugin,
  type RateLimitsConfig,
  resolveRateLimits,
} from "./rate-limits.ts";
import {
  createEnvFilesPlugin,
  createServerEntryPlugin,
  createSsrPlugin,
} from "./ssr.ts";
import { createVitestPlugins, skipUnderVitest } from "./vitest.ts";
import { createCloudflarePlugins } from "./worker-config.ts";

export interface Options {
  /**
   * Names for `getDb()` from `@acme/app/db`; none leaves it unused.
   */
  databases?: readonly string[];
  /**
   * Budgets for `rateLimit()` and `limit()` from `@acme/app/rate-limit`, and
   * new numbers for built-in ones.
   */
  rateLimits?: RateLimitsConfig;
}

/**
 * React Router, Cloudflare on workerd builds, and the `__ACME_*__` globals.
 * Under Vitest, tests run on workerd with a local D1 per database.
 */
const acme = ({ databases = [], rateLimits }: Options = {}): PluginOption[] => {
  checkDatabaseNames(databases);
  const budgets = resolveRateLimits(rateLimits);

  const cloudflarePlugins = createCloudflarePlugins(databases, budgets);
  const reactRouterPlugins = reactRouter();
  return [
    skipUnderVitest(createEnvFilesPlugin()),
    createIdentityPlugin(),
    createDatabasesPlugin(databases),
    createRateLimitsPlugin(budgets),
    createServerEntryPlugin(),
    createMigratePlugin(databases),
    createSsrPlugin(),
    ...cloudflarePlugins.map((plugin) => skipUnderVitest(plugin)),
    ...reactRouterPlugins.map((plugin) => skipUnderVitest(plugin)),
    createVitestPlugins(databases),
  ];
};

export default acme;
