import { readFileSync } from "node:fs";
import path from "node:path";
import {
  build as viteBuild,
  type EnvironmentOptions,
  type Plugin,
  type Rolldown,
  type ViteBuilder,
} from "vite";
import { getD1Binding } from "./d1.ts";
import {
  createMigrationImports,
  type DatabaseMigrations,
  readAppMajor,
  readMigrations,
} from "./migrations.ts";
import { createEnvFilesModule } from "./ssr.ts";
import { isWorkerd } from "./utils.ts";

const migrateEntryId = "virtual:acme/migrate";
const resolvedMigrateEntryId = `\0${migrateEntryId}`;
const migrateMainId = "virtual:acme/migrate-main";
const resolvedMigrateMainId = `\0${migrateMainId}`;
const envFilesId = "virtual:acme/migrate-env-files";
const resolvedEnvFilesId = `\0${envFilesId}`;
const appDbModule = "@acme/app/db";

const createMigrateMain = (migrations: DatabaseMigrations) => {
  const { imports, record } = createMigrationImports(migrations);
  return [
    'import { runMigrateScript } from "@acme/app/migrate";',
    ...imports,
    `await runMigrateScript(${record});`,
  ].join("\n");
};

// Static imports of shared chunks would run before the env files load.
const createMigrateEntry = (hasEnvFiles: boolean) => {
  return hasEnvFiles
    ? `import "${envFilesId}";\nawait import("${migrateMainId}");`
    : `import "${migrateMainId}";`;
};

const virtualIds = new Map(
  [migrateEntryId, migrateMainId, envFilesId].map((id) => [id, `\0${id}`]),
);

const resolveVirtualId = (id: string) => virtualIds.get(id) ?? null;

// Relative to migrate.js, so the build can move as a whole.
const getEnvPath = (root: string, outDir: string, envDir: string) => {
  const from = path.resolve(root, outDir);
  const envPath = path.relative(from, path.resolve(root, envDir));
  return `${envPath.split(path.sep).join("/") || "."}/`;
};

// `towardTarget` maps each module to its next import on the way to the target.
const getChain = (towardTarget: ReadonlyMap<string, string>, start: string) => {
  const chain = [start];
  for (let id = towardTarget.get(start); id; id = towardTarget.get(id)) {
    chain.push(id);
  }
  return chain;
};

// One walk back through importers, so its cost is independent of how many
// migrations exist. Breadth-first, so each chain found is the shortest.
const findImportChains = (
  context: Rolldown.PluginContext,
  starts: readonly string[],
  target: string,
) => {
  const towardTarget = new Map<string, string>();
  const queue = [target];
  for (const id of queue) {
    const info = context.getModuleInfo(id);
    const importers = [
      ...(info?.importers ?? []),
      ...(info?.dynamicImporters ?? []),
    ];
    for (const importer of importers) {
      if (importer !== target && !towardTarget.has(importer)) {
        towardTarget.set(importer, id);
        queue.push(importer);
      }
    }
  }
  const reached = starts.filter((start) => towardTarget.has(start));
  return reached.map((start) => getChain(towardTarget, start));
};

// getDb() bypasses the migration's transaction, which holds the connection.
// SQLite then waits forever; Postgres writes outside the rollback.
const checkMigrationImports = async (
  context: Rolldown.PluginContext,
  root: string,
  migrations: DatabaseMigrations,
) => {
  const files = migrations.flatMap(({ directory, names }) => {
    return names.map((name) => path.join(directory, `${name}.ts`));
  });
  const resolved = await context.resolve(appDbModule, files[0]);
  if (!resolved) return;

  const chains = findImportChains(context, files, resolved.id);
  if (chains.length > 0) {
    const lines = chains.map((chain) => {
      const importers = chain.slice(0, -1).map((id) => path.relative(root, id));
      return `  ${[...importers, appDbModule].join(" imports ")}`;
    });
    const rule = "migrations must use the db passed to up and down";
    const message = `${rule}, never ${appDbModule}:\n${lines.join("\n")}`;
    context.error(message);
  }
};

const createMigrateOutput = (config: EnvironmentOptions) => {
  const serverOutput = config.build?.rolldownOptions?.output;
  const serverFile =
    !Array.isArray(serverOutput) && serverOutput?.entryFileNames;
  if (typeof serverFile !== "string") {
    throw new TypeError("React Router no longer names its server file");
  }

  // By module id: an app's own chunk could share any name.
  const entryFileNames = (chunk: { facadeModuleId: string | null }) => {
    const isMigrate = chunk.facadeModuleId === resolvedMigrateEntryId;
    return isMigrate ? "migrate.js" : serverFile;
  };
  return { entryFileNames };
};

// Relative paths: CI builds and deploys on different machines.
const getLocalPaths = (root: string, serverDirectory: string) => {
  const outDir = path.dirname(serverDirectory);
  const configPath = path.join(serverDirectory, "wrangler.json");
  return {
    appPath: path.relative(outDir, root),
    configPath: path.relative(outDir, configPath),
  };
};

const readD1DatabaseNames = (
  serverDirectory: string,
  databases: readonly string[],
) => {
  const configPath = path.join(serverDirectory, "wrangler.json");
  const configJson = readFileSync(configPath, "utf8");
  const { d1_databases: d1Databases = [] } = JSON.parse(configJson) as {
    d1_databases?: { binding: string; database_name: string }[];
  };
  const entries = databases.map((name) => {
    const binding = getD1Binding(name);
    const d1Database = d1Databases.find((entry) => entry.binding === binding);
    if (d1Database === undefined) {
      throw new Error(`no D1 binding ${binding} in ${configPath}`);
    }
    return [name, d1Database.database_name];
  });
  return Object.fromEntries(entries) as Record<string, string>;
};

const createD1Define = (
  root: string,
  serverDirectory: string,
  databases: readonly string[],
) => {
  const d1Databases = readD1DatabaseNames(serverDirectory, databases);
  const localPaths = getLocalPaths(root, serverDirectory);
  return {
    __ACME_APP_MAJOR__: String(readAppMajor(root)),
    __ACME_D1_DATABASES__: JSON.stringify(d1Databases),
    __ACME_LOCAL_PATHS__: JSON.stringify(localPaths),
  };
};

// Beside build/server/, not in it: wrangler uploads every .js file there.
// Bundled with every dependency, so it runs without node_modules.
const buildD1Migrate = async (
  builder: ViteBuilder,
  databases: readonly string[],
  migrations: DatabaseMigrations,
) => {
  const { root } = builder.config;
  const serverOutDir = builder.environments.ssr?.config.build.outDir ?? "";
  const serverDirectory = path.resolve(root, serverOutDir);
  const d1Define = createD1Define(root, serverDirectory, databases);
  const define = { ...builder.config.define, ...d1Define };
  const entryPlugin: Plugin = {
    name: "acme:migrate-d1",
    resolveId: (id) => (id === migrateEntryId ? resolvedMigrateEntryId : null),
    load: (id) => {
      if (id !== resolvedMigrateEntryId) return;

      return createMigrateMain(migrations);
    },
    async buildEnd() {
      await checkMigrationImports(this, root, migrations);
    },
  };
  await viteBuild({
    configFile: false,
    root,
    logLevel: builder.config.logLevel,
    define,
    plugins: [entryPlugin],
    // `d1-rest` points @acme/app's `#runtime/db` at D1 over REST.
    ssr: {
      noExternal: true,
      target: "node",
      resolve: { conditions: ["d1-rest", "module", "node", "production"] },
    },
    build: {
      ssr: true,
      outDir: path.dirname(serverDirectory),
      emptyOutDir: false,
      copyPublicDir: false,
      rolldownOptions: {
        input: migrateEntryId,
        output: { entryFileNames: "migrate.js", codeSplitting: false },
      },
    },
  });
};

interface MigrateBuild {
  root: string;
  outDir: string;
  envDir: string | false;
  migrations: DatabaseMigrations | undefined;
}

// Node only: the D1 build runs in CI, beside nothing but its secrets.
const loadVirtualModule = (id: string, build: MigrateBuild) => {
  const { root, outDir, envDir, migrations } = build;
  if (!migrations) return;

  const hasEnvFiles = envDir !== false;
  if (id === resolvedMigrateEntryId) return createMigrateEntry(hasEnvFiles);
  if (id === resolvedMigrateMainId) return createMigrateMain(migrations);
  if (id !== resolvedEnvFilesId || envDir === false) return;

  return createEnvFilesModule(getEnvPath(root, outDir, envDir));
};

// A second server entry, so code shared with the app lands in shared chunks.
export const createMigratePlugin = (databases: readonly string[]): Plugin => {
  let root = "";
  let envDir: string | false = "";
  let migrations: DatabaseMigrations | undefined;
  return {
    name: "acme:migrate",
    apply: "build",
    config: (config) => {
      root = path.resolve(config.root ?? "");
      envDir = config.envDir ?? "";
      migrations = readMigrations(root, databases);
      if (!migrations || isWorkerd) return;

      const define = { __ACME_APP_MAJOR__: String(readAppMajor(root)) };
      const input = { "acme-migrate": migrateEntryId };
      const build = { rolldownOptions: { input } };
      return { define, environments: { ssr: { build } } };
    },
    // Runs after React Router gives every server entry the same file name.
    configEnvironment: {
      order: "post",
      handler: (name, config) => {
        if (name !== "ssr" || !migrations || isWorkerd) return;

        const output = createMigrateOutput(config);
        return { build: { rolldownOptions: { output } } };
      },
    },
    resolveId: resolveVirtualId,
    load(id) {
      const { outDir } = this.environment.config.build;
      return loadVirtualModule(id, { root, outDir, envDir, migrations });
    },
    async buildEnd() {
      if (this.environment.name !== "ssr" || !migrations || isWorkerd) return;

      await checkMigrationImports(this, root, migrations);
    },
    buildApp: {
      order: "post",
      handler: async (builder) => {
        if (!migrations || !isWorkerd) return;

        await buildD1Migrate(builder, databases, migrations);
      },
    },
  };
};
