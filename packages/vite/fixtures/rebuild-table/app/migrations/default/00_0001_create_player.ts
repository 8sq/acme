import { batch, type MigrationDb, readAll, sql } from "@acme/app/migrate";

export const up = async (db: MigrationDb) => {
  await sql`create table player (id integer primary key, name text)`.execute(
    db,
  );
  await sql`create table game (id integer primary key, player_id integer references player (id))`.execute(
    db,
  );
  await sql`create view player_names as select name from player`.execute(db);
  await sql`create trigger game_added after insert on game begin update player set name = 'played' where id = new.player_id; end`.execute(
    db,
  );
  await batch(db, [
    sql`insert into player values (1, 'a'), (2, null)`.compile(db),
    sql`insert into game values (10, 1)`.compile(db),
  ]);
  const select = db.selectFrom("game").select("id").compile();
  const [games] = await readAll(db, [select]);
  if (games.rows.length !== 1) throw new Error("batch() inserted no game");
};

export const down = async (db: MigrationDb) => {
  await sql`drop view player_names`.execute(db);
  await db.schema.dropTable("game").execute();
  await db.schema.dropTable("player").execute();
};
