import { compareMigrationNames } from "@acme/shared/rules";
import type { Step } from "./d1-lock.server.ts";
import type { MigrationDb } from "./migrate.server.ts";

const migrationTable = "migrations";

const createTable = async (db: MigrationDb) => {
  await db.schema
    .createTable(migrationTable)
    .ifNotExists()
    .addColumn("database", "varchar(255)", (column) => column.notNull())
    .addColumn("name", "varchar(255)", (column) => column.notNull())
    .addColumn("timestamp", "varchar(255)", (column) => column.notNull())
    .addPrimaryKeyConstraint("migrations_pkey", ["database", "name"])
    .execute();
};

// Other tools also name theirs `migrations`. Columns are qualified because
// SQLite can read an unknown "name" as a string.
const checkColumns = async (db: MigrationDb) => {
  const columns = ["database", "name", "timestamp"].map((column) => {
    return `${migrationTable}.${column}`;
  });
  try {
    await db.selectFrom(migrationTable).select(columns).limit(0).execute();
  } catch (error) {
    const message = `cannot use the table "${migrationTable}": another tool may have created it`;
    throw new Error(message, { cause: error });
  }
};

export const createMigrationTable = async (db: MigrationDb) => {
  // Postgres can throw on `if not exists` while another run creates the table.
  await createTable(db).catch(() => createTable(db));
  await checkColumns(db);
};

// In name order. Names sharing a database share this table too.
export const readApplied = async (db: MigrationDb, database: string) => {
  const rows = await db
    .selectFrom(migrationTable)
    .select("name")
    .where("database", "=", database)
    .execute();
  return rows.map(({ name }) => String(name)).toSorted(compareMigrationNames);
};

export const recordStep = async (
  db: MigrationDb,
  database: string,
  { name, direction }: Step,
) => {
  if (direction === "up") {
    const timestamp = new Date().toISOString();
    const row = { database, name, timestamp };
    await db.insertInto(migrationTable).values(row).execute();
    return;
  }

  await db
    .deleteFrom(migrationTable)
    .where("database", "=", database)
    .where("name", "=", name)
    .execute();
};
