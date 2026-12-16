import { type MigrationDb, sql } from "@acme/app/migrate";

export const up = async (db: MigrationDb) => {
  await sql`create table temporary_one (id integer primary key)`.execute(db);
  await sql`insert into no_such_table values (1)`.execute(db);
};

export const down = async (db: MigrationDb) => {
  await sql`drop table temporary_one`.execute(db);
};
