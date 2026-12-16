import { getDb } from "#runtime/db";
import { sql } from "kysely";
import type { MigrationDb } from "./migrate.server.ts";

const lockTable = "migration_lock";
const lockRowId = "migration_lock";
// D1's clock, not each runner's: runners with skewed clocks still agree.
const now = sql<number>`unixepoch()`;

export interface Step {
  name: string;
  direction: "up" | "down";
}

interface LockTiming {
  leaseSeconds: number;
  renewalMs: number;
  waitMs: number;
  pollMs: number;
}

// The wait outlasts a lease, so a killed run's lock expires within it.
const defaultTiming: LockTiming = {
  leaseSeconds: 60,
  renewalMs: 15_000,
  waitMs: 120_000,
  pollMs: 2000,
};

const createLockTable = async (db: MigrationDb) => {
  await db.schema
    .createTable(lockTable)
    .ifNotExists()
    .addColumn("id", "varchar(255)", (column) => column.notNull().primaryKey())
    .addColumn("holder", "varchar(255)")
    .addColumn("expires_at", "integer")
    .addColumn("running_name", "varchar(255)")
    .addColumn("running_direction", "varchar(255)")
    .addColumn("bookmark", "varchar(255)")
    .execute();
  await db
    .insertInto(lockTable)
    .values({ id: lockRowId })
    .onConflict((conflict) => conflict.column("id").doNothing())
    .execute();
};

export const describeStep = (step: Step) => {
  const verb = step.direction === "up" ? "applying" : "reverting";
  return `${verb} ${step.name}`;
};

const readRunningStep = (row: Record<string, unknown>) => {
  const { running_name: name, running_direction: direction } = row;
  if (typeof name !== "string") return;
  if (direction !== "up" && direction !== "down") return;

  return { name, direction } satisfies Step;
};

// Compare-and-swap on the holder read, so two runs cannot both take it.
// A stopped step stays recorded: this run can be killed before undoing it.
const tryTakeLock = async (
  db: MigrationDb,
  holder: string,
  leaseSeconds: number,
) => {
  const row = await db
    .selectFrom(lockTable)
    .select(["holder", "expires_at", "running_name", "running_direction"])
    .select(["bookmark", now.as("now")])
    .where("id", "=", lockRowId)
    .executeTakeFirstOrThrow();
  const runningStep = readRunningStep(row);
  const secondsLeft = Number(row.expires_at) - row.now;
  if (row.holder !== null && secondsLeft > 0) {
    const step = runningStep ? ` (${describeStep(runningStep)})` : "";
    const refusal = `the migration lock is held by another run${step} for ${secondsLeft} more seconds, longer while that run renews it`;
    return { refusal };
  }

  const result = await db
    .updateTable(lockTable)
    .set({ holder, expires_at: sql`unixepoch() + ${leaseSeconds}` })
    .where("id", "=", lockRowId)
    .where("holder", "is", row.holder)
    // A restore puts an earlier holder back, with an earlier lease and step.
    .where("expires_at", "is", row.expires_at)
    .executeTakeFirst();
  if (result.numUpdatedRows !== 1n) {
    return { refusal: "the migration lock was taken by another run" };
  }

  const stoppedBookmark =
    typeof row.bookmark === "string" ? row.bookmark : undefined;
  return {
    isTakeover: row.holder !== null,
    stoppedStep: runningStep,
    stoppedBookmark,
  };
};

const waitForLock = async (
  db: MigrationDb,
  holder: string,
  { leaseSeconds, waitMs, pollMs }: LockTiming,
) => {
  const deadline = performance.now() + waitMs;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one attempt at a time
    const attempt = await tryTakeLock(db, holder, leaseSeconds);
    if (attempt.refusal === undefined) return attempt;

    if (performance.now() + pollMs > deadline) {
      const message = `gave up after ${waitMs / 1000} seconds: ${attempt.refusal}`;
      throw new Error(message);
    }
    // oxlint-disable-next-line no-await-in-loop -- one attempt at a time
    await new Promise((resolve) => {
      setTimeout(resolve, pollMs);
    });
  }
};

// True while `holder` still holds the lock.
const extendLease = async (
  db: MigrationDb,
  holder: string,
  leaseSeconds: number,
  step?: Step | null,
  bookmark?: string,
) => {
  const running =
    step === undefined
      ? {}
      : {
          // Kysely leaves `undefined` columns unchanged.
          running_name: step?.name ?? null,
          running_direction: step?.direction ?? null,
          bookmark: bookmark ?? null,
        };
  const result = await db
    .updateTable(lockTable)
    .set({ expires_at: sql`unixepoch() + ${leaseSeconds}`, ...running })
    .where("id", "=", lockRowId)
    .where("holder", "=", holder)
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
};

const clearLock = async (db: MigrationDb, holder: string) => {
  await db
    .updateTable(lockTable)
    .set({
      holder: null,
      expires_at: null,
      running_name: null,
      running_direction: null,
      bookmark: null,
    })
    .where("id", "=", lockRowId)
    .where("holder", "=", holder)
    .execute();
};

// Ends the lease but keeps the step, so the next run takes over and undoes it.
const expireLock = async (db: MigrationDb, holder: string) => {
  await db
    .updateTable(lockTable)
    .set({ expires_at: 0 })
    .where("id", "=", lockRowId)
    .where("holder", "=", holder)
    .execute();
};

const startRenewing = (
  database: string,
  holder: string,
  { leaseSeconds, renewalMs }: LockTiming,
  onLost: () => void,
) => {
  // Its own database: the run's queries would hold renewals back.
  const db = getDb(database);
  let renewal = Promise.resolve();
  // A failed renewal is retried on the next tick.
  const renew = () => {
    renewal = extendLease(db, holder, leaseSeconds)
      .then((isHeld) => {
        if (!isHeld) onLost();
      })
      .catch(() => undefined);
  };
  const timer = setInterval(renew, renewalMs);
  return async () => {
    clearInterval(timer);
    await renewal;
  };
};

const createHeldLock = (
  db: MigrationDb,
  database: string,
  holder: string,
  timing: LockTiming,
) => {
  const { leaseSeconds } = timing;
  let isLost = false;
  const stopRenewing = startRenewing(database, holder, timing, () => {
    isLost = true;
  });

  const checkHeld = () => {
    if (isLost) {
      throw new Error("lost the migration lock: another run took it");
    }
  };

  // Records the step in progress, or none, for a run that takes over.
  // `bookmark` is the state to restore if this run is killed in the step.
  const markStep = async (step: Step | null, bookmark?: string) => {
    checkHeld();
    isLost ||= !(await extendLease(db, holder, leaseSeconds, step, bookmark));
    checkHeld();
  };

  // A failed release never masks the run's outcome: the lease expires anyway.
  const release = async (keepsStep = false) => {
    await stopRenewing();
    const releasing = keepsStep ? expireLock : clearLock;
    await releasing(db, holder).catch(() => undefined);
  };

  // Asks D1: another run may have taken over since the last renewal.
  const confirmHeld = async () => {
    try {
      isLost ||= !(await extendLease(db, holder, leaseSeconds));
    } catch (error) {
      const message = "could not confirm the migration lock";
      throw new Error(message, { cause: error });
    }
    checkHeld();
  };

  return { markStep, confirmHeld, release };
};

// A lease renewed until release(), so a killed run holds it only briefly.
export const acquireD1Lock = async (
  db: MigrationDb,
  database: string,
  timing = defaultTiming,
) => {
  await createLockTable(db);
  const holder = crypto.randomUUID();
  const { isTakeover, stoppedStep, stoppedBookmark } = await waitForLock(
    db,
    holder,
    timing,
  );
  const lock = createHeldLock(db, database, holder, timing);
  return { isTakeover, stoppedStep, stoppedBookmark, ...lock };
};
