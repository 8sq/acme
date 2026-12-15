import type { ControlledTransaction } from "kysely";
import { getDb, getDbKind } from "#runtime/db";
import { sql } from "kysely";
import type { MigrationDb } from "./migrate.server.ts";

interface SqliteHost {
  name: string;
  file: string;
}

const findSqliteHost = async (
  db: MigrationDb,
  name: string,
  hosts: SqliteHost[],
) => {
  const query = sql<{ file: string }>`
    select file from pragma_database_list where name = 'main'`;
  const { rows } = await query.execute(db);
  const file = rows[0]?.file ?? "";
  // Each in-memory database is its own, and has no file.
  const host = hosts.find((other) => file !== "" && other.file === file);
  if (host === undefined) hosts.push({ name, file });
  return host?.name ?? null;
};

interface PostgresHost {
  name: string;
  key: number;
  session: string;
  transaction: ControlledTransaction<unknown>;
}

const readSession = async (db: MigrationDb) => {
  const query = sql<{ session: string }>`
    select concat('user ', current_user, ', schemas ', current_schemas(false)) as session`;
  const { rows } = await query.execute(db);
  return rows[0]?.session ?? "";
};

// Advisory locks are per database: a key held by a host is taken only there.
// URLs cannot tell, as two can spell the same database differently.
const findPostgresHost = async (
  db: MigrationDb,
  name: string,
  hosts: PostgresHost[],
) => {
  const session = await readSession(db);
  for (const host of hosts) {
    const query = sql<{ isFree: boolean }>`
      select pg_try_advisory_xact_lock(${host.key}::bigint) as "isFree"`;
    // oxlint-disable-next-line no-await-in-loop -- one database at a time
    const { rows } = await query.execute(db);
    if (rows[0]?.isFree === true) continue;

    // Sharing runs both on the host's connection, as its user and schemas.
    if (session !== host.session) {
      const message = `shares a Postgres database with "${host.name}", but not its user and schemas: ${session}; "${host.name}" has ${host.session}`;
      throw new Error(message);
    }
    return host.name;
  }

  const key = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
  const transaction = await db.startTransaction().execute();
  hosts.push({ name, key, session, transaction });
  await sql`select pg_advisory_xact_lock(${key}::bigint)`.execute(transaction);
  return null;
};

// Maps a name to the earlier one on the same database. Others are left out.
export const findSharedDatabases = async (names: readonly string[]) => {
  const hostNames = new Map<string, string>();
  if (names.length < 2) return hostNames;

  const sqliteHosts: SqliteHost[] = [];
  const postgresHosts: PostgresHost[] = [];
  const findHost = async (name: string) => {
    const db = getDb(name);
    const kind: string = getDbKind(db);
    if (kind === "sqlite") return findSqliteHost(db, name, sqliteHosts);
    if (kind === "postgres") return findPostgresHost(db, name, postgresHosts);
    // D1 databases are named `<worker>-<name>`, so no two names share one.
    return null;
  };

  try {
    for (const name of names) {
      // oxlint-disable-next-line no-await-in-loop -- one database at a time
      const hostName = await findHost(name).catch((error: unknown) => {
        const message = `database "${name}": not migrated`;
        throw new Error(message, { cause: error });
      });
      if (hostName !== null) hostNames.set(name, hostName);
    }
  } finally {
    const closing = postgresHosts.map(({ transaction }) => {
      return transaction.rollback().execute();
    });
    await Promise.allSettled(closing);
  }
  return hostNames;
};
