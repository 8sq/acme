import { createRequire } from "node:module";
import path from "node:path";
import type { D1DatabaseLike } from "kysely-cloudflare";

// The app's: bundling wrangler would add it to every deployed migrate.js.
const requireWrangler = (appPath: string) => {
  const requireFromApp = createRequire(path.join(appPath, "package.json"));
  try {
    return requireFromApp("wrangler") as typeof import("wrangler");
  } catch (error) {
    const message = `--local needs wrangler installed in ${appPath}`;
    throw new Error(message, { cause: error });
  }
};

/**
 * The D1 databases both dev servers use, in the app's `.wrangler/state`.
 *
 * The process never exits before `dispose()`.
 */
export const openLocalD1 = async () => {
  const { appPath, configPath } = __ACME_LOCAL_PATHS__;
  const root = path.resolve(import.meta.dirname, appPath);
  const { getPlatformProxy } = requireWrangler(root);
  const { env, dispose } = await getPlatformProxy<
    Record<string, D1DatabaseLike | undefined>
  >({
    configPath: path.resolve(import.meta.dirname, configPath),
    persist: { path: path.join(root, ".wrangler/state/v3") },
    // By default a `remote: true` binding reaches the Cloudflare account.
    remoteBindings: false,
  });

  const getDatabase = (name: string) => {
    const binding = `${name.toUpperCase()}_DB`;
    const database = env[binding];
    if (!database) {
      throw new Error(`no D1 binding ${binding} in the built wrangler.json`);
    }
    return database;
  };
  return { getDatabase, dispose };
};
