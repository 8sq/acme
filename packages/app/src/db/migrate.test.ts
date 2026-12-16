import { beforeEach, describe, expect, inject, it } from "vitest";
import { getDb } from "#runtime/db";
import {
  batch,
  getDbKind,
  type MigrationDb,
  type MigrationEvent,
  type Migrations,
  migrate,
  readAll,
  sql,
} from "./migrate.server.ts";
import { acquireD1Lock } from "./d1-lock.server.ts";

const database = inject("database");
const isD1 = database === "d1";
const databases = ["default", "audit"];
const migrationTables = ["migrations", "migration_lock"];

const createTableMigration = (table: string) => {
  return {
    up: async (db) => {
      await db.schema
        .createTable(table)
        .addColumn("id", "integer", (column) => column.primaryKey())
        .execute();
    },
    down: async (db) => {
      await db.schema.dropTable(table).execute();
    },
  } satisfies Migrations[string];
};

const brokenMigration: Migrations[string] = {
  up: async (db) => {
    await createTableMigration("broken").up(db);
    throw new Error("broken on purpose");
  },
  down: () => Promise.resolve(),
};

const defaultMigrations: Migrations = {
  "00_0001_widget": createTableMigration("widget"),
  "00_0002_gadget": createTableMigration("gadget"),
  "01_0001_gizmo": createTableMigration("gizmo"),
};

const auditMigrations: Migrations = {
  "00_0001_entry": createTableMigration("entry"),
};

const impatientTiming = {
  leaseSeconds: 60,
  renewalMs: 15_000,
  waitMs: 300,
  pollMs: 100,
};

const migrations = { default: defaultMigrations, audit: auditMigrations };

// Postgres checks the deferred foreign key at commit, so the commit fails.
const uncommittableMigration: Migrations[string] = {
  up: async (db) => {
    await sql`create table parent (id integer primary key)`.execute(db);
    const child = sql`create table child (parent_id integer references parent deferrable initially deferred)`;
    await child.execute(db);
    await sql`insert into child (parent_id) values (1)`.execute(db);
  },
  down: () => Promise.resolve(),
};

const script = isD1 ? "build/migrate.js --local" : "build/server/migrate.js";
const laterMajorRefusal = `applied 02_0001_later is past this build's major 01; roll back with that later build: node ${script} 01 --db default`;
const notInBuildRefusal =
  "applied 01_0002_newer is not in this build; migrate with a build that has it";
const lateRefusal =
  "00_0002_gadget is not applied, but the later 01_0001_gizmo is; only a hotfix of an older major runs late";

const createEmptyMigrations = (names: readonly string[]) => {
  const entries = names.map((name): [string, Migrations[string]] => {
    const run = () => Promise.resolve();
    return [name, { up: run, down: run }];
  });
  return { default: Object.fromEntries(entries) };
};

const insertApplied = async (name: string) => {
  const timestamp = new Date().toISOString();
  const insert = sql`insert into migrations (database, name, timestamp) values ('default', ${name}, ${timestamp})`;
  await insert.execute(getDb("default"));
};

const resetDatabases = async () => {
  const tables = ["widget", "gadget", "gizmo", "entry", "broken", "hotfix"];
  const deferredTables = ["child", "parent"];
  for (const name of databases) {
    for (const table of [...tables, ...deferredTables, ...migrationTables]) {
      // oxlint-disable-next-line no-await-in-loop
      await getDb(name).schema.dropTable(table).ifExists().execute();
    }
  }
};

const getTables = async (name: string) => {
  const tables = await getDb(name).introspection.getTables();
  return tables
    .map((table) => table.name)
    .filter((table) => !migrationTables.includes(table))
    .toSorted();
};

describe("migrate", () => {
  beforeEach(resetDatabases);

  it("migrates every database to its latest", async () => {
    await migrate(migrations, []);

    expect(await getTables("default")).toEqual(["gadget", "gizmo", "widget"]);
    expect(await getTables("audit")).toEqual(["entry"]);
  });

  it("runs nothing on another tool's migrations table", async () => {
    const db = getDb("default");
    await sql`create table migrations (id integer primary key, timestamp integer, name text)`.execute(
      db,
    );
    const running = migrate(migrations, ["--db", "default"]);

    await expect(running).rejects.toHaveProperty(
      "cause.message",
      'cannot use the table "migrations": another tool may have created it',
    );
    expect(await getTables("default")).toEqual([]);
  });

  it("reports each step before and after it runs, then persisted", async () => {
    const events: MigrationEvent[] = [];
    const collect = (event: MigrationEvent) => {
      events.push(event);
    };
    await migrate(migrations, ["00_0002", "--db", "default"], collect);
    await migrate(migrations, ["00_0001", "--db", "default"], collect);

    expect(events).toEqual([
      {
        type: "step",
        database: "default",
        name: "00_0001_widget",
        direction: "up",
        status: "running",
      },
      {
        type: "step",
        database: "default",
        name: "00_0001_widget",
        direction: "up",
        status: "done",
      },
      {
        type: "step",
        database: "default",
        name: "00_0002_gadget",
        direction: "up",
        status: "running",
      },
      {
        type: "step",
        database: "default",
        name: "00_0002_gadget",
        direction: "up",
        status: "done",
      },
      { type: "persisted", database: "default" },
      {
        type: "step",
        database: "default",
        name: "00_0002_gadget",
        direction: "down",
        status: "running",
      },
      {
        type: "step",
        database: "default",
        name: "00_0002_gadget",
        direction: "down",
        status: "done",
      },
      { type: "persisted", database: "default" },
    ]);
  });

  // A migration applied twice throws: its table already exists.
  it("only reports each database up to date when it is", async () => {
    await migrate(migrations, []);
    const events: MigrationEvent[] = [];
    const running = migrate(migrations, [], (event) => {
      events.push(event);
    });

    await expect(running).resolves.toBeUndefined();
    expect(events).toEqual([
      { type: "upToDate", database: "default" },
      { type: "upToDate", database: "audit" },
    ]);
  });

  it("limits a run to --db", async () => {
    await migrate(migrations, ["--db", "audit"]);

    expect(await getTables("default")).toEqual([]);
    expect(await getTables("audit")).toEqual(["entry"]);
  });

  it.each([
    {
      from: "none",
      target: "01_0001_gizmo",
      tables: ["gadget", "gizmo", "widget"],
    },
    { from: "01", target: "00_0001_widget", tables: ["widget"] },
    {
      from: "00_0001_widget",
      target: "00_0002",
      tables: ["gadget", "widget"],
    },
    { from: "01", target: "00_0002", tables: ["gadget", "widget"] },
    { from: "none", target: "00", tables: ["gadget", "widget"] },
    { from: "01", target: "00", tables: ["gadget", "widget"] },
    {
      from: "00_0001_widget",
      target: "01",
      tables: ["gadget", "gizmo", "widget"],
    },
    { from: "01", target: "none", tables: [] },
    { from: "none", target: "1", tables: ["gadget", "gizmo", "widget"] },
    { from: "01", target: "0_2", tables: ["gadget", "widget"] },
  ])("moves from $from to $target", async ({ from, target, tables }) => {
    await migrate(migrations, [from, "--db", "default"]);
    await migrate(migrations, [target, "--db", "default"]);

    expect(await getTables("default")).toEqual(tables);
  });

  it.each([
    { target: "99", tables: ["widget"] },
    { target: "100", tables: ["gadget", "widget"] },
  ])("orders major 100 after 99, to $target", async ({ target, tables }) => {
    const wideMigrations = {
      "99_0001_widget": createTableMigration("widget"),
      "100_0001_gadget": createTableMigration("gadget"),
    };
    await migrate({ default: wideMigrations }, [target, "--db", "default"]);

    expect(await getTables("default")).toEqual(tables);
  });

  it.runIf(!isD1)(
    "rolls every database back when a later one fails",
    async () => {
      const events: MigrationEvent[] = [];
      const withBrokenAudit = {
        default: { "00_0001_widget": createTableMigration("widget") },
        audit: { "00_0001_broken": brokenMigration },
      };
      const running = migrate(withBrokenAudit, [], (event) => {
        events.push(event);
      });

      await expect(running).rejects.toThrow(
        'database "audit": migration failed at 00_0001_broken',
      );
      expect(await getTables("default")).toEqual([]);
      expect(events).toEqual([
        {
          type: "step",
          database: "default",
          name: "00_0001_widget",
          direction: "up",
          status: "running",
        },
        {
          type: "step",
          database: "default",
          name: "00_0001_widget",
          direction: "up",
          status: "done",
        },
        {
          type: "step",
          database: "audit",
          name: "00_0001_broken",
          direction: "up",
          status: "running",
        },
        {
          type: "step",
          database: "audit",
          name: "00_0001_broken",
          direction: "up",
          status: "failed",
        },
        { type: "rolledBack", database: "default" },
        { type: "rolledBack", database: "audit" },
      ]);
    },
  );

  it.runIf(isD1)("keeps earlier databases migrated on D1", async () => {
    const events: MigrationEvent[] = [];
    const withBrokenAudit = {
      default: { "00_0001_widget": createTableMigration("widget") },
      audit: { "00_0001_broken": brokenMigration },
    };
    const running = migrate(withBrokenAudit, [], (event) => {
      events.push(event);
    });

    await expect(running).rejects.toThrow(
      'database "audit": migration failed at 00_0001_broken',
    );
    expect(await getTables("default")).toEqual(["widget"]);
    expect(events).toEqual([
      {
        type: "step",
        database: "default",
        name: "00_0001_widget",
        direction: "up",
        status: "running",
      },
      {
        type: "step",
        database: "default",
        name: "00_0001_widget",
        direction: "up",
        status: "done",
      },
      {
        type: "step",
        database: "audit",
        name: "00_0001_broken",
        direction: "up",
        status: "running",
      },
      {
        type: "step",
        database: "audit",
        name: "00_0001_broken",
        direction: "up",
        status: "failed",
      },
      { type: "persisted", database: "default" },
      { type: "persisted", database: "audit" },
    ]);
  });

  // The earlier database commits first, so it stays migrated.
  it.runIf(database === "postgres")(
    "names what stayed migrated when a commit fails",
    async () => {
      const events: MigrationEvent[] = [];
      const withUncommittable = {
        default: { "00_0001_widget": createTableMigration("widget") },
        audit: { "00_0001_parent": uncommittableMigration },
      };
      const running = migrate(withUncommittable, [], (event) => {
        events.push(event);
      });

      await expect(running).rejects.toThrow('database "audit": commit failed');
      expect(await getTables("default")).toEqual(["widget"]);
      expect(await getTables("audit")).toEqual([]);
      expect(events).toEqual([
        {
          type: "step",
          database: "default",
          name: "00_0001_widget",
          direction: "up",
          status: "running",
        },
        {
          type: "step",
          database: "default",
          name: "00_0001_widget",
          direction: "up",
          status: "done",
        },
        {
          type: "step",
          database: "audit",
          name: "00_0001_parent",
          direction: "up",
          status: "running",
        },
        {
          type: "step",
          database: "audit",
          name: "00_0001_parent",
          direction: "up",
          status: "done",
        },
        { type: "persisted", database: "default" },
        { type: "rolledBack", database: "audit" },
      ]);
    },
  );

  it.each([
    { args: ["00"], message: "a target needs --db <name>" },
    {
      args: ["00_0003", "--db", "default"],
      message:
        'database "default": unknown target "00_0003": no such migration in this build',
    },
    {
      args: ["02", "--db", "default"],
      message:
        'database "default": unknown target "02": no migrations of major 02 in this build, only 00, 01',
    },
    { args: ["--db", "nope"], message: "not in @acme/vite's databases: nope" },
    { args: ["00", "01"], message: "usage: migrate.js" },
  ])("refuses $args with nothing run", async ({ args, message }) => {
    await expect(migrate(migrations, args)).rejects.toThrow(message);

    expect(await getTables("default")).toEqual([]);
  });

  it("refuses a migration without down before migrating any", async () => {
    const { down: _down, ...entry } = createTableMigration("entry");
    const downless = { "00_0001_entry": entry } as unknown as Migrations;
    const running = migrate({ ...migrations, audit: downless }, []);

    await expect(running).rejects.toThrow(
      'database "audit": no down in 00_0001_entry',
    );
    expect(await getTables("default")).toEqual([]);
  });

  it("refuses invalid names before migrating any database", async () => {
    const badAudit = { "00_0002_entry": createTableMigration("entry") };
    const running = migrate({ ...migrations, audit: badAudit }, []);

    await expect(running).rejects.toThrow(
      "00_0002_entry breaks the sequence: major 00 starts at 00_0001",
    );
    expect(await getTables("default")).toEqual([]);
  });

  it("reverts in name order, whatever order they were applied in", async () => {
    const reverted: string[] = [];
    const recording = Object.fromEntries(
      Object.entries(defaultMigrations).map(([name, migration]) => {
        const down = async (db: MigrationDb) => {
          reverted.push(name);
          await migration.down(db);
        };
        return [name, { ...migration, down }];
      }),
    );
    await migrate({ default: recording }, []);
    const timestamp = "2000-01-01T00:00:00.000Z";
    const backdate = sql`update migrations set timestamp = ${timestamp} where name = ${"01_0001_gizmo"}`;
    await backdate.execute(getDb("default"));
    await migrate({ default: recording }, ["none", "--db", "default"]);

    expect(reverted).toEqual([
      "01_0001_gizmo",
      "00_0002_gadget",
      "00_0001_widget",
    ]);
  });

  it.each([
    { from: "00_0002", name: "02_0001_later", refusal: laterMajorRefusal },
    { from: "00_0002", name: "01_0002_newer", refusal: notInBuildRefusal },
    { from: "00_0001", name: "01_0001_gizmo", refusal: lateRefusal },
  ])("refuses $name applied, from $from", async ({ from, name, refusal }) => {
    await migrate(migrations, [from, "--db", "default"]);
    await insertApplied(name);
    const running = migrate(migrations, ["--db", "default"]);

    await expect(running).rejects.toThrow('database "default": not migrated');
    await expect(running).rejects.toHaveProperty("cause.message", refusal);
    const tables = from === "00_0001" ? ["widget"] : ["gadget", "widget"];
    expect(await getTables("default")).toEqual(tables);
  });

  it("refuses a target while a newer build's migration is applied", async () => {
    await migrate(migrations, ["--db", "default"]);
    await insertApplied("01_0002_newer");
    const running = migrate(migrations, ["00", "--db", "default"]);

    await expect(running).rejects.toHaveProperty(
      "cause.message",
      notInBuildRefusal,
    );
    expect(await getTables("default")).toEqual(["gadget", "gizmo", "widget"]);
  });

  it.each([
    { name: "01_0002_newer", args: [] },
    { name: "00_0003_hotfix", args: [] },
    { name: "00_0003_hotfix", args: ["01"] },
  ])(
    "skips a migrated database with a newer build's $name applied, $args",
    async ({ name, args }) => {
      await migrate(migrations, []);
      await insertApplied(name);
      const events: MigrationEvent[] = [];
      await migrate(migrations, [...args, "--db", "default"], (event) => {
        events.push(event);
      });

      const skipped = { database: "default", notInBuild: [name] };
      expect(events).toEqual([{ type: "skipped", ...skipped }]);
    },
  );

  it.each([
    { names: ["00_0001_a"], target: "00_0001_a" },
    { names: ["00_0001_a"], target: "00" },
    { names: [], target: "none" },
  ])(
    "refuses target $target with a newer migration past it, on $names",
    async ({ names, target }) => {
      await migrate(createEmptyMigrations(["00_0001_a", "00_0002_b"]), []);
      const build = createEmptyMigrations(names);
      const running = migrate(build, [target, "--db", "default"]);

      await expect(running).rejects.toHaveProperty(
        "cause.message",
        expect.stringMatching(/^applied 00_000\d_[ab] is not in this build/u),
      );
    },
  );

  it.each([
    { names: ["00_0001_a", "01_0001_b"] },
    { names: ["00_0001_a"] },
    { names: [] },
  ])(
    "prints a rollback command the later build can run, from $names",
    async ({ names }) => {
      const laterBuild = createEmptyMigrations([...names, "02_0001_later"]);
      await migrate(laterBuild, []);
      const build = createEmptyMigrations(names);
      const refusal = await migrate(build, []).catch((error: unknown) => error);
      const { message } = (refusal as Error).cause as Error;
      const command = new RegExp(`node ${script} (\\S+) --db default`, "u");
      const target = command.exec(message)?.[1] ?? "no command";
      await migrate(laterBuild, [target, "--db", "default"]);

      const applied = await sql<{ name: string }>`
        select name from migrations order by name`.execute(getDb("default"));
      expect(applied.rows.map(({ name }) => name)).toEqual(names);
      expect(message.includes("dropping their data")).toBe(names.length === 0);
      await expect(migrate(build, [])).resolves.toBeUndefined();
    },
  );

  it("applies a hotfix of an older major late, once", async () => {
    const hotfix = { ...createTableMigration("hotfix"), hotfix: true };
    const fixed = { ...defaultMigrations, "00_0003_hotfix": hotfix };
    await migrate(migrations, []);
    const steps: string[] = [];
    const collectStep = (event: MigrationEvent) => {
      if (event.type === "step" && event.status === "done") {
        steps.push(`${event.direction} ${event.name}`);
      }
    };
    await migrate({ ...migrations, default: fixed }, [], collectStep);
    await migrate({ ...migrations, default: fixed }, [], collectStep);
    await migrate({ default: fixed }, ["none", "--db", "default"], collectStep);

    expect(steps).toEqual([
      "up 00_0003_hotfix",
      "down 01_0001_gizmo",
      "down 00_0003_hotfix",
      "down 00_0002_gadget",
      "down 00_0001_widget",
    ]);
  });

  it.each([
    { name: "00_0003_late", isHotfix: false, last: "01_0001_gizmo" },
    { name: "00_0001_widget", isHotfix: true, last: "00_0002_gadget" },
  ])(
    "refuses $name late, hotfix: $isHotfix",
    async ({ name, isHotfix, last }) => {
      await migrate(migrations, [last, "--db", "default"]);
      const unapply = sql`delete from migrations where name = ${name}`;
      await unapply.execute(getDb("default"));
      const late = { ...createTableMigration("late"), hotfix: isHotfix };
      const lateMigrations = { ...defaultMigrations, [name]: late };
      const running = migrate({ default: lateMigrations }, ["--db", "default"]);

      await expect(running).rejects.toHaveProperty(
        "cause.message",
        `${name} is not applied, but the later ${last} is; only a hotfix of an older major runs late`,
      );
    },
  );

  it("waits for a concurrent run, then finds it done", async () => {
    const runs = [migrate(migrations, []), migrate(migrations, [])];
    await expect(Promise.all(runs)).resolves.toBeDefined();

    expect(await getTables("audit")).toEqual(["entry"]);
  }, 15_000);

  it.runIf(isD1)("gives up on a held lock, naming its step", async () => {
    const db = getDb("default");
    const lock = await acquireD1Lock(db, "default");
    await lock.markStep({ name: "00_0001_widget", direction: "up" });
    const second = acquireD1Lock(db, "default", impatientTiming);

    await expect(second).rejects.toThrow(
      /^gave up after 0.3 seconds: the migration lock is held by another run \(applying 00_0001_widget\)/u,
    );
    await lock.release();
  });

  it.runIf(isD1)("hands a kept step to the next run", async () => {
    const db = getDb("default");
    const step = { name: "00_0001_widget", direction: "up" } as const;
    const first = await acquireD1Lock(db, "default");
    await first.markStep(step, "bookmark");
    await first.release(true);
    // Killed before undoing it: the step must outlive this run too.
    const second = await acquireD1Lock(db, "default");
    await second.release(true);
    const third = await acquireD1Lock(db, "default");
    await third.release();
    const fourth = await acquireD1Lock(db, "default");
    await fourth.release();

    const stopped = { stoppedStep: step, stoppedBookmark: "bookmark" };
    expect(second).toMatchObject({ isTakeover: true, ...stopped });
    expect(third).toMatchObject({ isTakeover: true, ...stopped });
    expect(fourth.isTakeover).toBe(false);
    expect(fourth.stoppedStep).toBeUndefined();
  });

  it.runIf(database === "sqlite")(
    "leaves the app's busy timeout as it was",
    async () => {
      await migrate(migrations, []);
      const pragma = sql`pragma busy_timeout`.execute(getDb("default"));

      expect((await pragma).rows).toEqual([{ timeout: 5000 }]);
    },
  );

  it.runIf(isD1)("takes over an expired lock, naming its step", async () => {
    await migrate(migrations, ["00_0001", "--db", "default"]);
    const expire = sql`update migration_lock set holder = 'killed', expires_at = unixepoch() - 1, running_name = '00_0002_gadget', running_direction = 'up'`;
    await expire.execute(getDb("default"));
    const events: MigrationEvent[] = [];
    const running = migrate(migrations, ["--db", "default"], (event) => {
      events.push(event);
    });

    await expect(running).rejects.toThrow('database "default": not migrated');
    expect(events).toEqual([
      {
        type: "lockTakenOver",
        database: "default",
        stoppedStep: { name: "00_0002_gadget", direction: "up" },
      },
    ]);
    expect(await getTables("default")).toEqual(["widget"]);
  });

  it.runIf(isD1)("renews its lease while running", async () => {
    const db = getDb("default");
    // Whole seconds on D1's clock, so a lease shorter than 2 s can lapse.
    const timing = { ...impatientTiming, leaseSeconds: 2, renewalMs: 200 };
    const lock = await acquireD1Lock(db, "default", timing);
    await new Promise((resolve) => {
      setTimeout(resolve, 3500);
    });

    const second = acquireD1Lock(db, "default", timing);
    await expect(second).rejects.toThrow("held by another run");
    await lock.release();
    const third = await acquireD1Lock(db, "default", timing);
    await third.release();
  });

  it.runIf(isD1)("stops at the next step once its lock is lost", async () => {
    const db = getDb("default");
    const lock = await acquireD1Lock(db, "default");
    await sql`update migration_lock set holder = 'other'`.execute(db);

    const step = { name: "00_0001_widget", direction: "up" } as const;
    await expect(lock.markStep(step)).rejects.toThrow(
      "lost the migration lock: another run took it",
    );
    await lock.release();
  });

  it.runIf(isD1)(
    "refuses to repeat a failed step, until repaired",
    async () => {
      const broken = { ...auditMigrations, "00_0002_broken": brokenMigration };
      const failing = migrate({ audit: broken }, ["--db", "audit"]);
      await expect(failing).rejects.toThrow("migration failed");
      const refused = migrate({ audit: broken }, ["--db", "audit"]);
      await expect(refused).rejects.toHaveProperty(
        "cause.message",
        expect.stringMatching(
          /^a run stopped while applying 00_0002_broken, leaving it half applied; repair it by hand, .* wrangler d1 execute AUDIT_DB --local /u,
        ),
      );

      const repair = sql`update migration_lock set running_name = null`;
      await repair.execute(getDb("audit"));
      const retry = migrate(migrations, ["--db", "audit"]);
      await expect(retry).resolves.toBeUndefined();
    },
  );

  it.runIf(!isD1)("releases its lock after a failure", async () => {
    const broken = { ...auditMigrations, "00_0002_broken": brokenMigration };
    const failing = migrate({ audit: broken }, ["--db", "audit"]);
    await expect(failing).rejects.toThrow("migration failed");

    // A held lock would make this run throw instead.
    const retry = migrate(migrations, ["--db", "audit"]);
    await expect(retry).resolves.toBeUndefined();
  });

  it.runIf(!isD1)("rolls every step back when one fails", async () => {
    const events: MigrationEvent[] = [];
    const broken = { ...auditMigrations, "00_0002_broken": brokenMigration };
    const failing = migrate({ audit: broken }, ["--db", "audit"], (event) => {
      events.push(event);
    });
    await expect(failing).rejects.toThrow("migration failed");

    expect(await getTables("audit")).toEqual([]);
    expect(events).toEqual([
      {
        type: "step",
        database: "audit",
        name: "00_0001_entry",
        direction: "up",
        status: "running",
      },
      {
        type: "step",
        database: "audit",
        name: "00_0001_entry",
        direction: "up",
        status: "done",
      },
      {
        type: "step",
        database: "audit",
        name: "00_0002_broken",
        direction: "up",
        status: "running",
      },
      {
        type: "step",
        database: "audit",
        name: "00_0002_broken",
        direction: "up",
        status: "failed",
      },
      { type: "rolledBack", database: "audit" },
    ]);
  });

  it.runIf(isD1)("keeps what ran before a failure on D1", async () => {
    const events: MigrationEvent[] = [];
    const broken = { ...auditMigrations, "00_0002_broken": brokenMigration };
    const failing = migrate({ audit: broken }, ["--db", "audit"], (event) => {
      events.push(event);
    });
    await expect(failing).rejects.toThrow("migration failed");

    expect(await getTables("audit")).toEqual(["broken", "entry"]);
    expect(events).toEqual([
      {
        type: "step",
        database: "audit",
        name: "00_0001_entry",
        direction: "up",
        status: "running",
      },
      {
        type: "step",
        database: "audit",
        name: "00_0001_entry",
        direction: "up",
        status: "done",
      },
      {
        type: "step",
        database: "audit",
        name: "00_0002_broken",
        direction: "up",
        status: "running",
      },
      {
        type: "step",
        database: "audit",
        name: "00_0002_broken",
        direction: "up",
        status: "failed",
      },
      { type: "persisted", database: "audit" },
    ]);
  });
});

describe("migration exports", () => {
  beforeEach(resetDatabases);

  it("passes a db that getDbKind() and sql work on", async () => {
    const kinds: string[] = [];
    const up = async (db: MigrationDb) => {
      kinds.push(getDbKind(db));
      await sql`create table widget (id integer primary key)`.execute(db);
    };
    const down = () => Promise.resolve();
    await migrate({ default: { "00_0001_widget": { up, down } } }, []);

    expect(kinds).toEqual([database]);
    expect(await getTables("default")).toEqual(["widget"]);
  });

  it("runs batch() and readAll() inside a migration", async () => {
    const outcomes: unknown[] = [];
    const up = async (db: MigrationDb) => {
      await createTableMigration("widget").up(db);
      const insert = (id: number) => {
        return sql`insert into widget (id) values (${id})`.compile(db);
      };
      await batch(db, [insert(1), insert(2)]);
      // The repeated id fails the batch, so 3 must not stay.
      const failing = batch(db, [insert(3), insert(1)]);
      outcomes.push(await failing.catch(() => "failed"));
      const select = db.selectFrom("widget").select("id").orderBy("id");
      const [{ rows }] = await readAll(db, [select.compile()]);
      outcomes.push(rows);
    };
    const down = () => Promise.resolve();
    await migrate({ default: { "00_0001_widget": { up, down } } }, []);

    expect(outcomes).toEqual(["failed", [{ id: 1 }, { id: 2 }]]);
  });
});
