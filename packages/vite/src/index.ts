import { cloudflare, type PluginConfig } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import type { PluginOption } from "vite";
import { getD1Databases } from "./d1.ts";
import { checkDatabaseNames, createDatabasesPlugin } from "./databases.ts";
import { createIdentityPlugin } from "./identity.ts";
import { createMigratePlugin } from "./migrate.ts";
import {
  createEnvFilesPlugin,
  createServerEntryPlugin,
  createSsrPlugin,
} from "./ssr.ts";
import { isWorkerd } from "./utils.ts";
import { createVitestPlugins, skipUnderVitest } from "./vitest.ts";

export interface Options {
  /**
   * Names for `getDb()` from `@acme/app/db`; none leaves it unused.
   */
  databases?: readonly string[];
}

type WorkerConfig = Parameters<
  Extract<PluginConfig["config"], (...args: never[]) => unknown>
>[0];

// `nodejs_compat` is for `node:crypto`.
const createWorkerConfig =
  (names: readonly string[]) => (config: WorkerConfig) => {
    // The plugin appends these flags to the app's, so skip one already there.
    const compatibilityFlags = config.compatibility_flags.includes(
      "nodejs_compat",
    )
      ? []
      : ["nodejs_compat"];
    const d1Databases = getD1Databases(names, config.name ?? "");
    return {
      compatibility_flags: compatibilityFlags,
      ...(d1Databases.length > 0 && { d1_databases: d1Databases }),
    };
  };

/**
 * React Router, Cloudflare on workerd builds, and the `__ACME_*__` globals.
 * Under Vitest, tests run on workerd with a local D1 per database.
 */
const acme = ({ databases = [] }: Options = {}): PluginOption[] => {
  checkDatabaseNames(databases);

  const cloudflarePlugins = isWorkerd
    ? cloudflare({
        viteEnvironment: { name: "ssr" },
        config: createWorkerConfig(databases),
      })
    : [];
  const reactRouterPlugins = reactRouter();
  return [
    skipUnderVitest(createEnvFilesPlugin()),
    createIdentityPlugin(),
    createDatabasesPlugin(databases),
    createServerEntryPlugin(),
    createMigratePlugin(databases),
    createSsrPlugin(),
    ...cloudflarePlugins.map((plugin) => skipUnderVitest(plugin)),
    ...reactRouterPlugins.map((plugin) => skipUnderVitest(plugin)),
    createVitestPlugins(databases),
  ];
};

export default acme;
