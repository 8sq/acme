import { type MigrationDb, sql } from "@acme/app/migrate";

export const up = async (db: MigrationDb) => {
  await sql`create table temporary_one (id integer primary key)`.execute(db);
  await new Promise((resolve) => {
    setTimeout(resolve, 120_000);
  });
};

export const down = async (db: MigrationDb) => {
  await sql`drop table temporary_one`.execute(db);
};
