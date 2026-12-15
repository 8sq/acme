import type { ControlledTransaction } from "kysely";
import { acquireD1Lock, type Step } from "./d1-lock.server.ts";
import { createRestorePoint, getDb, getDbKind } from "#runtime/db";
import { compareMigrationNames } from "@acme/shared/rules";
import { sql } from "kysely";
import type {
  MigrationDb,
  MigrationEvent,
  Migrations,
} from "./migrate.server.ts";
import { setRebuildListener } from "./rebuild-table.server.ts";
import {
  createMigrationTable,
  readApplied,
  recordStep,
} from "./migration-table.server.ts";
import { findSharedDatabases } from "./shared-database.server.ts";
import { getSteps, getTargetCount } from "./version-check.server.ts";

type Report = (event: MigrationEvent) => void;
// D1 records the step in its lock row, for a run that takes over.
type MarkStep = (step: Step | null) => Promise<void>;

type D1Lock = Awaited<ReturnType<typeof acquireD1Lock>>;
type RestorePoint = NonNullable<Awaited<ReturnType<typeof createRestorePoint>>>;

// `targetCount` is how many migrations, in name order, stay applied.
interface DatabaseRun {
  database: string;
  migrations: Migrations;
  targetCount: number;
  hasTarget: boolean;
  transaction?: ControlledTransaction<unknown>;
  d1Lock?: D1Lock;
  restorePoint?: RestorePoint;
  running?: string;
  hasSteps: boolean;
  isCommitted: boolean;
  isRestored: boolean;
  restoreError?: unknown;
}

const runSteps = async (
  db: MigrationDb,
  run: DatabaseRun,
  report: Report,
  markStep: MarkStep = () => Promise.resolve(),
) => {
  const { database, migrations } = run;
  const applied = await readApplied(db, database);
  // Where the build of each target puts this script.
  const script =
    run.d1Lock === undefined ? "build/server/migrate.js" : "build/migrate.js";
  const check = { ...run, appMajor: __ACME_APP_MAJOR__, script };
  const { steps, notInBuild } = getSteps(check, applied);
  if (notInBuild.length > 0) report({ type: "skipped", database, notInBuild });
  setRebuildListener(db, (tables) => {
    report({ type: "rebuilding", database, tables });
  });

  for (const { name, direction } of steps) {
    const step = { type: "step" as const, database, name, direction };
    // oxlint-disable-next-line no-await-in-loop -- migrations run in order
    await markStep({ name, direction });
    run.running = name;
    run.hasSteps = true;
    report({ ...step, status: "running" });
    try {
      // oxlint-disable-next-line no-await-in-loop -- migrations run in order
      await migrations[name]?.[direction](db);
      // oxlint-disable-next-line no-await-in-loop -- migrations run in order
      await recordStep(db, database, { name, direction });
    } catch (error) {
      report({ ...step, status: "failed" });
      throw error;
    }
    report({ ...step, status: "done" });
  }
  await markStep(null);
  delete run.running;
};

// Not Kysely's lock id: its migrators on the same database would block ours.
const postgresLockId = 5_077_236_158_559_334_355n;

// The commit releases this lock, so no run reads between commit and unlock.
const lockPostgres = async (db: MigrationDb) => {
  await sql`set local lock_timeout = '1h'`.execute(db);
  const lock = sql`select pg_advisory_xact_lock(${sql.lit(postgresLockId)})`;
  await lock.execute(db);
  await sql`set local lock_timeout to default`.execute(db);
};

// Locks stay held until the run ends: no run migrates under a restore.
// The bookmark comes after the lock, so a restore keeps the lock held.
const runD1 = async (db: MigrationDb, run: DatabaseRun, report: Report) => {
  const { database } = run;
  const lock = await acquireD1Lock(db, database);
  run.d1Lock = lock;
  if (lock.isTakeover) {
    report({ type: "lockTakenOver", database, stoppedStep: lock.stoppedStep });
  }

  const restorePoint = await createRestorePoint(database);
  if (restorePoint !== null) {
    run.restorePoint = restorePoint;
    const { bookmark } = restorePoint;
    report({ type: "restorePoint", database, bookmark });
  }

  await runSteps(db, run, report, lock.markStep);
  run.isCommitted = true;
};

// `host` is the earlier run on the same database, if any. Both then share its
// transaction: a second one would wait for the first's locks forever.
const migrateUncommitted = async (
  run: DatabaseRun,
  host: DatabaseRun | undefined,
  report: Report,
) => {
  if (host?.transaction !== undefined) {
    run.transaction = host.transaction;
    await runSteps(host.transaction, run, report);
    return;
  }

  const db = getDb(run.database);
  await createMigrationTable(db);
  if (!db.getExecutor().adapter.supportsTransactionalDdl) {
    await runD1(db, run, report);
    return;
  }

  const transaction = await db.startTransaction().execute();
  run.transaction = transaction;
  // SQLite needs no lock: its driver starts transactions `begin immediate`.
  if (getDbKind(db) === "postgres") await lockPostgres(transaction);
  await runSteps(transaction, run, report);
};

// Commits every run on the same database: they share the transaction.
const commit = async (
  { transaction }: DatabaseRun,
  databaseRuns: readonly DatabaseRun[],
) => {
  await transaction?.commit().execute();
  for (const run of databaseRuns) {
    if (run.transaction === transaction) run.isCommitted = true;
  }
};

// A failed rollback still hands its connection back to the pool.
// Its transaction then ends when the pool closes on exit.
const rollBack = async (databaseRuns: readonly DatabaseRun[]) => {
  const uncommitted = databaseRuns.filter(({ isCommitted }) => !isCommitted);
  const transactions = uncommitted.map(({ transaction }) => transaction);
  for (const transaction of new Set(transactions)) {
    if (transaction === undefined) continue;

    // oxlint-disable-next-line no-await-in-loop -- one database at a time
    await transaction
      .rollback()
      .execute()
      .catch(() => undefined);
  }
};

// Only while its lock is held: a restore would erase another run's changes.
const restoreD1 = async (databaseRuns: readonly DatabaseRun[]) => {
  for (const run of databaseRuns) {
    const { restorePoint, d1Lock } = run;
    if (restorePoint === undefined || !run.hasSteps) continue;

    try {
      // oxlint-disable-next-line no-await-in-loop -- one database at a time
      await d1Lock?.confirmHeld();
      // oxlint-disable-next-line no-await-in-loop -- one database at a time
      await restorePoint.restore();
      run.isRestored = true;
    } catch (error) {
      run.restoreError = error;
    }
  }
};

const releaseD1Locks = async (databaseRuns: readonly DatabaseRun[]) => {
  for (const { d1Lock } of databaseRuns) {
    // oxlint-disable-next-line no-await-in-loop -- one database at a time
    await d1Lock?.release();
  }
};

const reportOutcomes = (
  databaseRuns: readonly DatabaseRun[],
  report: Report,
  hasFailed: boolean,
) => {
  for (const run of databaseRuns) {
    if (!run.hasSteps) continue;

    const { database, restorePoint, restoreError } = run;
    // Without a transaction (D1), the steps before a failure stay applied.
    const isKept =
      !run.isRestored && (run.isCommitted || run.transaction === undefined);
    report({ type: isKept ? "persisted" : "rolledBack", database });
    if (hasFailed && isKept && restorePoint !== undefined) {
      const { command } = restorePoint;
      const reason =
        restoreError instanceof Error ? restoreError.message : undefined;
      report({ type: "restoreCommand", database, command, reason });
    }
  }
};

const createDatabaseRun = (
  database: string,
  migrations: Migrations,
  target: string | undefined,
) => {
  const names = Object.keys(migrations).toSorted(compareMigrationNames);
  const targetCount = getTargetCount(database, names, target);
  return {
    database,
    migrations,
    targetCount,
    hasTarget: target !== undefined,
    hasSteps: false,
    isCommitted: false,
    isRestored: false,
  };
};

export const migrateDatabases = async (
  migrationsByDatabase: Record<string, Migrations>,
  databases: readonly string[],
  options: { target?: string; restoreOnFailure: boolean },
  report: Report,
) => {
  const { target, restoreOnFailure } = options;
  const databaseRuns: DatabaseRun[] = databases.map((database) => {
    const migrations = migrationsByDatabase[database] ?? {};
    return createDatabaseRun(database, migrations, target);
  });

  const hostNames = await findSharedDatabases(databases);
  let activeRun: DatabaseRun | undefined;
  let isCommitting = false;
  let hasFailed = false;
  try {
    for (const run of databaseRuns) {
      activeRun = run;
      const hostName = hostNames.get(run.database);
      const host = databaseRuns.find(({ database }) => database === hostName);
      // oxlint-disable-next-line no-await-in-loop -- one database at a time
      await migrateUncommitted(run, host, report);
    }
    isCommitting = true;
    for (const run of databaseRuns) {
      if (run.isCommitted) continue;

      activeRun = run;
      // oxlint-disable-next-line no-await-in-loop -- one database at a time
      await commit(run, databaseRuns);
    }
  } catch (error) {
    hasFailed = true;
    await rollBack(databaseRuns);
    if (restoreOnFailure) await restoreD1(databaseRuns);
    if (activeRun === undefined) throw error;

    const { database, running } = activeRun;
    const stepFailure =
      running === undefined ? "not migrated" : `migration failed at ${running}`;
    const failure = isCommitting ? "commit failed" : stepFailure;
    const message = `database "${database}": ${failure}`;
    throw new Error(message, { cause: error });
  } finally {
    await releaseD1Locks(databaseRuns);
    reportOutcomes(databaseRuns, report, hasFailed);
  }
};
