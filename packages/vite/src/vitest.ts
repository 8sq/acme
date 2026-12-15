import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin, UserConfig } from "vite";
import { unstable_readConfig as readWranglerConfig } from "wrangler";
import { getD1Binding } from "./d1.ts";

// Not `process.env.VITEST`: a build started by a test inherits it.
const isVitestConfig = ({ plugins = [] }: UserConfig) => {
  return plugins.some((plugin) => {
    return plugin && "name" in plugin && plugin.name === "vitest:config";
  });
};

export const skipUnderVitest = (plugin: Plugin): Plugin => {
  const { apply } = plugin;
  return {
    ...plugin,
    apply: (config, env) => {
      if (isVitestConfig(config)) return false;

      return typeof apply === "function"
        ? apply(config, env)
        : apply === undefined || apply === env.command;
    },
  };
};

// The Cloudflare build takes a package export as `main`; the test pool takes
// only a file.
const resolveMain = (configPath: string) => {
  const { main } = readWranglerConfig(
    { config: configPath },
    { preserveOriginalMain: true, hideWarnings: true },
  );
  if (main === undefined || /\.[mc]?[jt]sx?$/u.test(main)) return;

  return createRequire(configPath).resolve(main);
};

export const createVitestPlugins = async (
  databases: readonly string[],
): Promise<Plugin[]> => {
  // Spares builds and dev the import, which takes 250 ms.
  if (!process.env.VITEST) return [];

  const { cloudflareTest } = await import("@cloudflare/vitest-plugin");
  let configPath = "";
  const testPlugin = cloudflareTest(() => ({
    main: resolveMain(configPath),
    // By default a `remote: true` binding reaches the Cloudflare account.
    remoteBindings: false,
    wrangler: { configPath },
    miniflare: { d1Databases: databases.map((name) => getD1Binding(name)) },
  }));
  const configPathPlugin: Plugin = {
    name: "acme:vitest",
    configResolved: ({ root }) => {
      configPath = path.join(root, "wrangler.jsonc");
    },
  };
  return [configPathPlugin, testPlugin].map((plugin) => ({
    ...plugin,
    apply: isVitestConfig,
  }));
};
