import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin, UserConfig } from "vite";
import type { ViteUserConfig } from "vitest/config";
import { unstable_readConfig as readWranglerConfig } from "wrangler";
import { getD1Binding } from "./d1.ts";
import {
  createMigrationImports,
  readAppMajor,
  readMigrations,
} from "./migrations.ts";

const setupPath = path.join(import.meta.dirname, "vitest-setup.ts");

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

const createTestMigrationsPlugin = (databases: readonly string[]): Plugin => {
  let root = "";
  return {
    name: "acme:vitest-migrations",
    config: (config: ViteUserConfig) => {
      root = path.resolve(config.root ?? "");
      if (!readMigrations(root, databases)) return;

      const appSetupFiles = [config.test?.setupFiles ?? []].flat();
      // Set here, as Vite would append a returned list: the app's setup files
      // may need the tables. Vitest runs setup files in parallel by default.
      config.test = {
        ...config.test,
        setupFiles: [setupPath, ...appSetupFiles],
        sequence: { ...config.test?.sequence, setupFiles: "list" },
      };
      return { define: { __ACME_APP_MAJOR__: String(readAppMajor(root)) } };
    },
    // Vitest caches modules across runs by file, and setupPath never changes.
    configureVitest: ({ defineCacheKeyGenerator }) => {
      defineCacheKeyGenerator(({ id }) => (id === setupPath ? false : null));
    },
    // In watch mode, an added or removed migration changes the setup file.
    configureServer: ({ watcher }) => {
      const migrationsPath = path.join(root, "app", "migrations", path.sep);
      const reloadSetup = (file: string) => {
        if (!path.resolve(file).startsWith(migrationsPath)) return;

        watcher.emit("change", setupPath);
      };
      watcher.on("add", reloadSetup);
      watcher.on("unlink", reloadSetup);
    },
    load: (id) => {
      if (id !== setupPath) return;

      const migrations = readMigrations(root, databases) ?? [];
      const { imports, record } = createMigrationImports(migrations);
      return [
        'import { migrate } from "@acme/app/migrate";',
        ...imports,
        `await migrate(${record}, []);`,
      ].join("\n");
    },
  };
};

// Fakes that count without windows: a test never races the clock.
const createTestRateLimitsPlugin = (): Plugin => ({
  name: "acme:vitest-rate-limits",
  config: (config: ViteUserConfig) => {
    const root = path.resolve(config.root ?? "");
    const require = createRequire(path.join(root, "package.json"));
    const fakesPath = require.resolve("@acme/app/testing/rate-limits");
    const appSetupFiles = [config.test?.setupFiles ?? []].flat();
    config.test = { ...config.test, setupFiles: [fakesPath, ...appSetupFiles] };
  },
});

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
    // Miniflare drops this flag when the app's wrangler.jsonc has it too.
    miniflare: {
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: databases.map((name) => getD1Binding(name)),
    },
  }));
  const configPathPlugin: Plugin = {
    name: "acme:vitest",
    configResolved: ({ root }) => {
      configPath = path.join(root, "wrangler.jsonc");
    },
  };
  const migrationsPlugin = createTestMigrationsPlugin(databases);
  const plugins = [
    configPathPlugin,
    createTestRateLimitsPlugin(),
    migrationsPlugin,
    testPlugin,
  ];
  return plugins.map((plugin) => ({
    ...plugin,
    apply: isVitestConfig,
  }));
};
