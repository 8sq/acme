import { beforeEach, describe, expect, inject, it } from "vitest";
import { getDb } from "#runtime/db";
import {
  type MigrationDb,
  type MigrationEvent,
  migrate,
  rebuildTable,
  sql,
  type TableRebuild,
} from "./migrate.server.ts";

const isPostgres = inject("database") === "postgres";
const down = () => Promise.resolve();

const run = async (statements: readonly string[]) => {
  for (const statement of statements) {
    // oxlint-disable-next-line no-await-in-loop -- statements run in order
    await sql.raw(statement).execute(getDb("default"));
  }
};

const read = async (query: string) => {
  const { rows } = await sql.raw(query).execute(getDb("default"));
  return rows;
};

const migrateWith = async (up: (db: MigrationDb) => Promise<void>) => {
  // On D1, a step that failed just before would block this run.
  await run(["drop table if exists migration_lock"]);
  const events: MigrationEvent[] = [];
  const migrations = { default: { "00_0001_rebuild": { up, down } } };
  await migrate(migrations, ["--db", "default"], (event) => {
    events.push(event);
  });
  return events;
};

const rebuild = (table: string, options: TableRebuild) => {
  return migrateWith((db) => rebuildTable(db, table, options));
};

const requiredName: TableRebuild = {
  create: (table) => {
    return table
      .addColumn("id", "integer", (column) => column.primaryKey())
      .addColumn("name", "text", (column) => column.notNull());
  },
  copy: "select id, coalesce(name, 'unknown') as name from player -- all",
};

const reset = async () => {
  await run([
    "drop view if exists player_names",
    ...["seat", "game", "player", "node", "left_side", "right_side"].map(
      (table) => `drop table if exists ${table}`,
    ),
    "drop table if exists migrations",
    "drop table if exists migration_lock",
  ]);
};

describe.runIf(!isPostgres)("rebuildTable on SQLite and D1", () => {
  beforeEach(reset);

  it("rebuilds a table and those referencing it, with their data", async () => {
    await run([
      "create table player (id integer primary key, name text)",
      // Awkward on purpose: a column named as a table, quotes, a comment.
      "create table Game (id integer primary key autoincrement, player integer not null references [PLAYER](id) /* references player */, note text default 'references player', twice integer as (id * 2), check (Game.id > 0))",
      'create table seat (id integer primary key, game_id integer references "game" (id) on delete cascade)',
      "create index game_player on game (player)",
      "create view player_names as select name from player",
      "create trigger seat_added after insert on seat begin update game set note = 'seated' where id = new.game_id; end",
      "insert into player values (1, 'a'), (2, null)",
      "insert into game (id, player) values (10, 1), (11, 2), (50, 2)",
      "delete from game where id = 50",
      "insert into seat values (100, 10), (101, 11)",
    ]);
    const query =
      "select type, name from sqlite_master where name not like 'sqlite%' and name not like 'migration%' and name not like '_cf%' order by name";
    const before = await read(query);
    const events = await rebuild("player", requiredName);

    expect(events).toContainEqual({
      type: "rebuilding",
      database: "default",
      tables: ["player", "Game", "seat"],
    });
    expect(await read(query)).toEqual(before);
    expect(await read("select name from player_names")).toEqual([
      { name: "a" },
      { name: "unknown" },
    ]);
    expect(await read("select id, player, note, twice from game")).toEqual([
      { id: 10, player: 1, note: "seated", twice: 20 },
      { id: 11, player: 2, note: "seated", twice: 22 },
    ]);
    expect(await read("select id, game_id from seat")).toEqual([
      { id: 100, game_id: 10 },
      { id: 101, game_id: 11 },
    ]);
    const tables = await read(
      "select sql from sqlite_master where name in ('Game', 'seat') order by name",
    );
    expect(tables).toEqual([
      { sql: expect.stringContaining('references "player"(id)') as string },
      { sql: expect.stringContaining('references "Game" (id)') as string },
    ]);
    await expect(
      run(["insert into player (id, name) values (3, null)"]),
    ).rejects.toThrow("NOT NULL");
    // 51, not 12: ids of deleted rows are never reused.
    await run(["insert into game (player) values (1)"]);
    expect(await read("select max(id) as id from game")).toEqual([{ id: 51 }]);
  });

  it("copies the columns both shapes have by default", async () => {
    await run([
      "create table player (id integer primary key, name text, old text)",
      "insert into player values (1, 'a', 'b')",
    ]);
    await rebuild("player", {
      create: (table) => {
        return requiredName
          .create(table)
          .addColumn("score", "integer", (column) => column.defaultTo(5));
      },
    });

    expect(await read("select * from player")).toEqual([
      { id: 1, name: "a", score: 5 },
    ]);
  });

  it("rebuilds a table that references itself", async () => {
    await run([
      "create table node (id integer primary key, parent_id integer references node (id) on delete cascade)",
      "insert into node values (1, 2), (2, null)",
    ]);
    await rebuild("node", {
      create: (table) => {
        return table
          .addColumn("id", "integer", (column) => column.primaryKey())
          .addColumn("parent_id", "integer", (column) => {
            return column.references("node.id").notNull();
          });
      },
      copy: "select id, coalesce(parent_id, id) as parent_id from node",
    });

    expect(await read("select * from node")).toEqual([
      { id: 1, parent_id: 2 },
      { id: 2, parent_id: 2 },
    ]);
  });

  it("changes nothing when the copy fails", async () => {
    await run([
      "create table player (id integer primary key, name text)",
      "create table game (id integer primary key, player_id integer references player (id))",
      "create view player_names as select name from player",
      "insert into player values (1, null)",
      "insert into game values (10, 1)",
    ]);
    const query =
      "select name, sql from sqlite_master where sql is not null and name not like 'migration%'";
    const before = await read(query);

    const { create } = requiredName;
    for (const copy of [undefined, "select id from player"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run at a time
      await expect(rebuild("player", { create, copy })).rejects.toThrow(
        "migration failed at 00_0001_rebuild",
      );
      // oxlint-disable-next-line no-await-in-loop -- one run at a time
      expect(await read(query)).toEqual(before);
    }
    expect(await read("select * from game")).toEqual([
      { id: 10, player_id: 1 },
    ]);
  });

  it("refuses a reference cycle and an unknown table", async () => {
    await run([
      "create table left_side (id integer primary key, other integer references right_side (id))",
      "create table right_side (id integer primary key, other integer references left_side (id))",
    ]);
    const { create } = requiredName;

    await expect(rebuild("left_side", { create })).rejects.toHaveProperty(
      "cause.message",
      "cannot rebuild tables in a reference cycle: left_side, right_side",
    );
    await expect(rebuild("missing", { create })).rejects.toHaveProperty(
      "cause.message",
      'no table "missing" to rebuild',
    );
    await run(["drop table left_side", "drop table right_side"]);
  });
});

describe.runIf(isPostgres)("rebuildTable on Postgres", () => {
  it("refuses", async () => {
    await expect(rebuild("player", requiredName)).rejects.toHaveProperty(
      "cause.message",
      "rebuildTable() is for SQLite and D1: use alterTable()",
    );
  });
});
