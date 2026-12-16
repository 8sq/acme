import { acquireD1Lock, describeStep, type Step } from "./d1-lock.server.ts";
import type { DatabaseRun, Report } from "./migrator.server.ts";
import type { MigrationDb } from "./migrate.server.ts";
import { createRestorePoint } from "#runtime/db";
import { readApplied } from "./migration-table.server.ts";

// A recorded step had finished: its run was killed just after.
const isStepRecorded = async (
  db: MigrationDb,
  database: string,
  step: Step,
) => {
  const applied = await readApplied(db, database);
  return applied.includes(step.name) === (step.direction === "up");
};

// The lock, with any step an earlier run left half applied undone first.
export const acquireCleanLock = async (
  db: MigrationDb,
  run: DatabaseRun,
  report: Report,
  restoreOnFailure: boolean,
): ReturnType<typeof acquireD1Lock> => {
  const { database } = run;
  const lock = await acquireD1Lock(db, database);
  run.d1Lock = lock;
  const { isTakeover, stoppedStep, stoppedBookmark } = lock;
  if (isTakeover) report({ type: "lockTakenOver", database, stoppedStep });
  if (stoppedStep === undefined) return lock;

  run.hasStoppedStep = true;
  const isFinished = await isStepRecorded(db, database, stoppedStep);
  const restorePoint =
    isFinished || stoppedBookmark === undefined
      ? null
      : await createRestorePoint(database, stoppedBookmark);
  if (restorePoint === null) {
    await lock.markStep(null);
    run.hasStoppedStep = false;
    return lock;
  }

  const { bookmark, command } = restorePoint;
  if (!restoreOnFailure) {
    const message = `a run stopped while ${describeStep(stoppedStep)}, leaving it half applied; to undo every write since that run started, run: ${command}; or repair it by hand, then set running_name to null in migration_lock`;
    throw new Error(message);
  }

  await lock.confirmHeld();
  await restorePoint.restore();
  run.hasStoppedStep = false;
  report({ type: "restored", database, bookmark });
  // The restored lock row is the stopped run's, so this run holds no lock.
  await lock.release();
  return acquireCleanLock(db, run, report, restoreOnFailure);
};

// Only while its lock is held: a restore would erase another run's changes.
export const restoreD1 = async (databaseRuns: readonly DatabaseRun[]) => {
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

export const releaseD1Locks = async (databaseRuns: readonly DatabaseRun[]) => {
  for (const run of databaseRuns) {
    const hasFailedStep = run.running !== undefined && !run.isRestored;
    const keepsStep = run.hasStoppedStep || hasFailedStep;
    // oxlint-disable-next-line no-await-in-loop -- one database at a time
    await run.d1Lock?.release(keepsStep);
  }
};
