import type { Kysely } from "kysely";
import type { Migration } from "kysely/migration";
import { getDbKind as getRuntimeDbKind, openLocalDatabases } from "#runtime/db";
import { checkMigrationNames } from "@acme/shared/rules";
import { migrateDatabases } from "./migrator.server.ts";

export { Kysely, sql } from "kysely";
export { batch, type BatchResults, readAll } from "./batch.server.ts";
export { rebuildTable, type TableRebuild } from "./rebuild-table.server.ts";

/**
 * The `db` passed to `up` and `down`, typed loosely: schemas change over time.
 *
 * Use it, never `getDb()`: on SQLite and Postgres it is the run's transaction.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- Migration uses any
export type MigrationDb = Kysely<any>;

/**
 * The database behind a migration's `db`.
 */
export const getDbKind: (db: MigrationDb) => "sqlite" | "postgres" | "d1" =
  getRuntimeDbKind;

/**
 * Migrations by name, `XX_YYYY_migration_name`, each with `up` and `down`.
 *
 * Never rename one that has run, nor its entry in `@acme/vite`'s `databases`:
 * `migrations` stores both names.
 * Each must stay correct while older builds of its major keep writing.
 * A `hotfix` of an older major may run after later migrations have.
 */
export type Migrations = Record<
  string,
  Required<Migration> & { hotfix?: boolean }
>;

/**
 * Progress from `migrate()`: each step before and after it runs, then how each
 * database ended.
 *
 * Steps inside a transaction are only kept once `persisted` follows.
 * `rebuilding` comes from `rebuildTable()`, inside a step.
 * `skipped` means a newer build ran first: `notInBuild` lists its migrations.
 * `upToDate` means the database needed no step.
 * `lockTakenOver` means a D1 run stopped holding the lock, at `stoppedStep`.
 * `restored` means that step was undone, back to before its run.
 * `restoreCommand` undoes a failed run's D1 changes that stayed applied.
 */
export type MigrationEvent =
  | {
      type: "step";
      database: string;
      name: string;
      direction: "up" | "down";
      status: "running" | "done" | "failed";
    }
  | { type: "persisted" | "rolledBack" | "upToDate"; database: string }
  | { type: "rebuilding"; database: string; tables: readonly string[] }
  | { type: "skipped"; database: string; notInBuild: readonly string[] }
  | { type: "restorePoint"; database: string; bookmark: string }
  | { type: "restored"; database: string; bookmark: string }
  | {
      type: "restoreCommand";
      database: string;
      command: string;
      reason?: string;
    }
  | {
      type: "lockTakenOver";
      database: string;
      stoppedStep?: { name: string; direction: "up" | "down" };
    };

// The build imports migration modules untyped, past the `Migrations` type.
const checkDowns = (database: string, migrations: Migrations) => {
  const downless = Object.keys(migrations).filter(
    (name) => typeof migrations[name]?.down !== "function",
  );
  if (downless.length > 0) {
    const list = downless.join(", ");
    const message = `database "${database}": no down in ${list}; use () => Promise.resolve() if nothing needs reverting`;
    throw new Error(message);
  }
};

const localUsage = openLocalDatabases === null ? "" : " [--local]";
const usage = `usage: migrate.js [<target>] [--db <name>] [--d1-restore-on-failure]${localUsage} [--no-color]`;

// workerd, where the D1 tests run, has no `parseArgs` from node:util.
const parseMigrateArgs = (args: readonly string[]) => {
  const positionals: string[] = [];
  let database: string | undefined;
  let restoreOnFailure = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--db" && database === undefined) {
      database = args[index + 1];
      index += 1;
      if (database === undefined) throw new Error(usage);
    } else if (arg === "--d1-restore-on-failure" && !restoreOnFailure) {
      restoreOnFailure = true;
    } else if (arg.startsWith("-") || positionals.length > 0) {
      throw new Error(usage);
    } else {
      positionals.push(arg);
    }
  }

  const [target] = positionals;
  if (target !== undefined && database === undefined) {
    throw new Error("a target needs --db <name>: names are per database");
  }
  return { target, database, restoreOnFailure };
};

/**
 * Migrates each database in `@acme/vite`'s order, to its latest or `target`.
 *
 * A failure rolls back every database.
 * Two names may share one SQLite or Postgres database, each with its history.
 * On D1, which has no transactions, steps already run stay applied, unless
 * `--d1-restore-on-failure` restores their Time Travel bookmark. Without it,
 * D1 runs are refused after one stopped mid-step, until that step is undone.
 *
 * @param args `[<target>] [--db <name>] [--d1-restore-on-failure]`. A target
 * is a name, `XX_YYYY`, `XX` or `none`.
 */
export const migrate = async (
  migrationsByDatabase: Record<string, Migrations>,
  args: readonly string[],
  onProgress: (event: MigrationEvent) => void = () => undefined,
) => {
  const { target, database, restoreOnFailure } = parseMigrateArgs(args);
  const givenNames = [database, ...Object.keys(migrationsByDatabase)];
  const unknownNames = givenNames.filter(
    (name) => name !== undefined && !__ACME_DATABASES__.includes(name),
  );
  if (unknownNames.length > 0) {
    const message = `not in @acme/vite's databases: ${unknownNames.join(", ")}`;
    throw new Error(message);
  }

  for (const [name, migrations] of Object.entries(migrationsByDatabase)) {
    const names = Object.keys(migrations);
    checkMigrationNames(names);
    checkDowns(name, migrations);
  }

  const databases = database === undefined ? __ACME_DATABASES__ : [database];
  const options = { target, restoreOnFailure };
  await migrateDatabases(migrationsByDatabase, databases, options, onProgress);
};

const colorCodes = { green: 32, red: 31 };

// NO_COLOR (no-color.org) turns colors off, even with FORCE_COLOR set.
// FORCE_COLOR turns them on for piped output, as in CI logs.
const hasColors = (args: readonly string[]) => {
  if (args.includes("--no-color")) return false;

  const { NO_COLOR: noColor, FORCE_COLOR: forceColor } = process.env;
  if (noColor !== undefined && noColor !== "") return false;
  if (forceColor !== undefined) {
    return forceColor !== "0" && forceColor !== "false";
  }

  return process.stdout.isTTY && process.stdout.hasColors();
};

// The events printed as one uncolored line.
const getNotice = (event: MigrationEvent) => {
  if (event.type === "upToDate") return "migrations up to date";
  if (event.type === "skipped") {
    return `skipped, a newer build applied ${event.notInBuild.join(", ")}`;
  }
  if (event.type === "restorePoint") {
    return `restore point ${event.bookmark}`;
  }
  if (event.type === "restored") {
    return `restored ${event.bookmark}, from before that run`;
  }
  if (event.type === "restoreCommand") {
    const { reason, command } = event;
    const failure = reason === undefined ? "" : `restore failed (${reason}); `;
    return `${failure}to undo, run: ${command}`;
  }
  if (event.type === "lockTakenOver") {
    const { stoppedStep: step } = event;
    const verb = step?.direction === "down" ? "reverting" : "applying";
    const stop = step ? `, which stopped while ${verb} ${step.name}` : "";
    return `took over the expired lock of a run${stop}`;
  }
  return null;
};

const createProgressWriter = (colors: boolean) => {
  const paint = (color: keyof typeof colorCodes, text: string) => {
    return colors ? `\u001B[${colorCodes[color]}m${text}\u001B[39m` : text;
  };

  return (event: MigrationEvent) => {
    // On the running step's line, before its "done!".
    if (event.type === "rebuilding") {
      process.stdout.write(`rebuilding ${event.tables.join(", ")}... `);
      return;
    }

    const notice = getNotice(event);
    if (notice !== null) {
      console.log(`${event.database}: ${notice}`);
      return;
    }

    if (event.type !== "step") {
      const isPersisted = event.type === "persisted";
      const outcome = isPersisted
        ? paint("green", "persisted")
        : paint("red", "rolled back");
      console.log(`${event.database}: ${outcome}`);
      return;
    }

    if (event.status === "running") {
      const verb = event.direction === "up" ? "applying" : "reverting";
      process.stdout.write(`${event.database}: ${verb} ${event.name}... `);
      return;
    }

    const isDone = event.status === "done";
    console.log(isDone ? paint("green", "done!") : paint("red", "failed!"));
  };
};

const getErrorLines = (error: unknown): string[] => {
  if (!(error instanceof Error)) return [String(error)];

  const causeLines =
    error.cause === undefined ? [] : getErrorLines(error.cause);
  return [error.message, ...causeLines.map((line) => `  ${line}`)];
};

const reportError = (error: unknown) => {
  const lines = getErrorLines(error);
  console.error(lines.join("\n"));
  process.exitCode = 1;
};

const openForScript = async (
  openDatabases: NonNullable<typeof openLocalDatabases>,
) => {
  try {
    return await openDatabases();
  } catch (error) {
    reportError(error);
    // A local D1 that fails to start leaves handles that nothing can close.
    // oxlint-disable-next-line unicorn/no-process-exit
    return process.exit();
  }
};

/**
 * Runs `migrate()` on `process.argv`, as `build/server/migrate.js` does.
 *
 * On D1, `--local` migrates the dev servers' databases, not the deployed ones.
 * Sets exit code 1 on any failure; `getDb()` closes the databases on exit.
 */
export const runMigrateScript = async (
  migrationsByDatabase: Record<string, Migrations>,
) => {
  const scriptArgs = process.argv.slice(2);
  let args = scriptArgs.filter((arg) => arg !== "--no-color");
  let closeLocalDatabases: (() => Promise<void>) | undefined;
  try {
    // Elsewhere `--local` stays in `args`, which migrate() then refuses.
    if (openLocalDatabases !== null && args.includes("--local")) {
      if (args.includes("--d1-restore-on-failure")) {
        const message =
          "--local takes no --d1-restore-on-failure: local D1 has no Time Travel";
        throw new Error(message);
      }
      args = args.filter((arg) => arg !== "--local");
      closeLocalDatabases = await openForScript(openLocalDatabases);
    }
    const writeProgress = createProgressWriter(hasColors(scriptArgs));
    await migrate(migrationsByDatabase, args, writeProgress);
  } catch (error) {
    reportError(error);
  }
  await closeLocalDatabases?.().catch(reportError);
};
