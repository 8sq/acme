import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import type { PluginOption } from "vite";
import { createD1Config } from "./d1.ts";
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

/**
 * React Router, Cloudflare on workerd builds, and the `__ACME_*__` globals.
 * Under Vitest, tests run on workerd with a local D1 per database.
 */
const acme = ({ databases = [] }: Options = {}): PluginOption[] => {
  checkDatabaseNames(databases);

  const d1Config = createD1Config(databases);
  const cloudflarePlugins = isWorkerd
    ? cloudflare({
        viteEnvironment: { name: "ssr" },
        config: d1Config,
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
