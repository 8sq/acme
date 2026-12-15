import { getDb } from "#runtime/db";
import { sql } from "kysely";
import type { MigrationDb } from "./migrate.server.ts";

const lockTable = "acme_migration_lock";
const lockRowId = "migration_lock";
// D1's clock, not each runner's: runners with skewed clocks still agree.
const now = sql<number>`unixepoch()`;

export interface Step {
  name: string;
  direction: "up" | "down";
}

interface LeaseTiming {
  leaseSeconds: number;
  renewalMs: number;
}

const defaultTiming: LeaseTiming = { leaseSeconds: 60, renewalMs: 15_000 };

const createLockTable = async (db: MigrationDb) => {
  await db.schema
    .createTable(lockTable)
    .ifNotExists()
    .addColumn("id", "varchar(255)", (column) => column.notNull().primaryKey())
    .addColumn("holder", "varchar(255)")
    .addColumn("expires_at", "integer")
    .addColumn("running_name", "varchar(255)")
    .addColumn("running_direction", "varchar(255)")
    .execute();
  await db
    .insertInto(lockTable)
    .values({ id: lockRowId })
    .onConflict((conflict) => conflict.column("id").doNothing())
    .execute();
};

const describeStep = (step: Step) => {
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
const takeLock = async (
  db: MigrationDb,
  holder: string,
  leaseSeconds: number,
) => {
  const row = await db
    .selectFrom(lockTable)
    .select(["holder", "expires_at", "running_name", "running_direction"])
    .select(now.as("now"))
    .where("id", "=", lockRowId)
    .executeTakeFirstOrThrow();
  const runningStep = readRunningStep(row);
  const secondsLeft = Number(row.expires_at) - row.now;
  if (row.holder !== null && secondsLeft > 0) {
    const step = runningStep ? ` (${describeStep(runningStep)})` : "";
    const message = `the migration lock is held by another run${step} for ${secondsLeft} more seconds, longer while that run renews it`;
    throw new Error(message);
  }

  const result = await db
    .updateTable(lockTable)
    .set({
      holder,
      expires_at: sql`unixepoch() + ${leaseSeconds}`,
      running_name: null,
      running_direction: null,
    })
    .where("id", "=", lockRowId)
    .where("holder", "is", row.holder)
    .where(sql`coalesce(expires_at, 0)`, "<=", now)
    .executeTakeFirst();
  if (result.numUpdatedRows !== 1n) {
    throw new Error("the migration lock was taken by another run");
  }

  const isTakeover = row.holder !== null;
  return { isTakeover, stoppedStep: isTakeover ? runningStep : undefined };
};

// True while `holder` still holds the lock.
const extendLease = async (
  db: MigrationDb,
  holder: string,
  leaseSeconds: number,
  step?: Step | null,
) => {
  const running =
    step === undefined
      ? {}
      : {
          // Kysely leaves `undefined` columns unchanged.
          running_name: step?.name ?? null,
          running_direction: step?.direction ?? null,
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
    })
    .where("id", "=", lockRowId)
    .where("holder", "=", holder)
    .execute();
};

const startRenewing = (
  database: string,
  holder: string,
  { leaseSeconds, renewalMs }: LeaseTiming,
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

// A lease renewed until release(), so a killed run holds it only briefly.
export const acquireD1Lock = async (
  db: MigrationDb,
  database: string,
  timing = defaultTiming,
) => {
  const { leaseSeconds } = timing;
  await createLockTable(db);
  const holder = crypto.randomUUID();
  const { isTakeover, stoppedStep } = await takeLock(db, holder, leaseSeconds);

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
  const markStep = async (step: Step | null) => {
    checkHeld();
    isLost ||= !(await extendLease(db, holder, leaseSeconds, step));
    checkHeld();
  };

  // A failed release never masks the run's outcome: the lease expires anyway.
  const release = async () => {
    await stopRenewing();
    await clearLock(db, holder).catch(() => undefined);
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

  return { isTakeover, stoppedStep, markStep, confirmHeld, release };
};
