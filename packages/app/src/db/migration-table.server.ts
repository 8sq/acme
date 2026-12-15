import { compareMigrationNames } from "@acme/shared/rules";
import type { Step } from "./d1-lock.server.ts";
import type { MigrationDb } from "./migrate.server.ts";

const migrationTable = "acme_migration";

// Postgres can throw on `if not exists` while another run creates the table.
const createTable = async (
  db: MigrationDb,
  table: string,
  create: () => Promise<unknown>,
) => {
  try {
    await create();
  } catch (error) {
    const tables = await db.introspection.getTables();
    if (!tables.some(({ name }) => name === table)) throw error;
  }
};

export const createMigrationTable = async (db: MigrationDb) => {
  await createTable(db, migrationTable, () => {
    return db.schema
      .createTable(migrationTable)
      .ifNotExists()
      .addColumn("database", "varchar(255)", (column) => column.notNull())
      .addColumn("name", "varchar(255)", (column) => column.notNull())
      .addColumn("timestamp", "varchar(255)", (column) => column.notNull())
      .addPrimaryKeyConstraint("acme_migration_pkey", ["database", "name"])
      .execute();
  });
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
