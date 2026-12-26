import { spawn } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { Client } from "pg";
import type { UserConfig } from "vite";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { startD1RestServer } from "../testing/d1-rest-server.ts";
import { createMigratePlugin } from "./migrate.ts";

const fixturePath = path.join(import.meta.dirname, "../fixtures/two-databases");
const reactRouterPath = path.join(
  import.meta.dirname,
  "../node_modules/.bin/react-router",
);
const modulesPath = path.join(import.meta.dirname, "../node_modules");
const postgresUrl = process.env.ACME_TEST_POSTGRES_URL;
const migrationTables = new Set(["migrations", "migration_lock"]);
// The advisory lock id migrate.js takes on Postgres.
const postgresLockId = "5077236158559334355";

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

const startCommand = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string> },
) => {
  // Color variables from the test runner would change migrate.js output.
  const inherited = {
    ...process.env,
    FORCE_COLOR: undefined,
    NO_COLOR: undefined,
  };
  const env = { ...inherited, ...options.env };
  const child = spawn(command, args, { cwd: options.cwd, env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exiting = new Promise<Run>((resolve) => {
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
  return { child, exiting };
};

const runCommand = (...command: Parameters<typeof startCommand>) => {
  return startCommand(...command).exiting;
};

const workerdEnv = { BUILD_TARGET: "workerd", ACME_WORKER_NAME: "fixture" };

const buildApp = async (root: string, env: Record<string, string> = {}) => {
  const run = await runCommand(reactRouterPath, ["build"], { cwd: root, env });
  if (run.code !== 0) throw new Error(run.stderr);
};

const runMigrate = (env: Record<string, string>, args: string[] = []) => {
  const script = path.join(fixturePath, "build/server/migrate.js");
  return runCommand(process.execPath, [script, ...args], { env });
};

const createSqliteEnv = () => {
  const directory = mkdtempSync(path.join(tmpdir(), "acme-migrate-"));
  return {
    DEFAULT_DATABASE_URL: `sqlite:${path.join(directory, "default.db")}`,
    AUDIT_DATABASE_URL: `sqlite:${path.join(directory, "audit.db")}`,
  };
};

const createPostgresDatabase = async (client: Client) => {
  const database = `acme_test_${crypto.randomUUID().replaceAll("-", "")}`;
  await client.query(`create database ${database}`);
  const url = new URL(postgresUrl ?? "");
  url.pathname = `/${database}`;
  return url.href;
};

const createPostgresEnv = async () => {
  const client = new Client(postgresUrl);
  await client.connect();
  const defaultUrl = await createPostgresDatabase(client);
  const auditUrl = await createPostgresDatabase(client);
  await client.end();
  return { DEFAULT_DATABASE_URL: defaultUrl, AUDIT_DATABASE_URL: auditUrl };
};

const getTables = async (url: string) => {
  if (url.startsWith("sqlite:")) {
    const database = new Database(url.slice("sqlite:".length));
    const query = "select name from sqlite_master where type = 'table'";
    const rows = database.prepare<[], { name: string }>(query).all();
    database.close();
    return rows
      .map((row) => row.name)
      .filter((name) => !migrationTables.has(name))
      .toSorted();
  }

  const client = new Client(url);
  await client.connect();
  const query = "select tablename from pg_tables where schemaname = 'public'";
  const { rows } = await client.query<{ tablename: string }>(query);
  await client.end();
  return rows
    .map((row) => row.tablename)
    .filter((name) => !migrationTables.has(name))
    .toSorted();
};

// Another migrator mid-run: it holds the lock and has applied the first
// migration, uncommitted until the returned function runs.
const startOtherRun = async (url: string) => {
  const statements = [
    "create table widget (id integer primary key)",
    "insert into migrations (database, name, timestamp) values ('default', '00_0001_create_widget', '2026-10-29T00:00:00.000Z')",
  ];
  if (url.startsWith("sqlite:")) {
    const database = new Database(url.slice("sqlite:".length));
    database.exec("begin immediate");
    for (const statement of statements) database.exec(statement);
    return () => {
      database.exec("commit");
      database.close();
      return Promise.resolve();
    };
  }

  const client = new Client(url);
  await client.connect();
  await client.query(`select pg_advisory_lock(${postgresLockId})`);
  await client.query("begin");
  for (const statement of statements) {
    // oxlint-disable-next-line no-await-in-loop
    await client.query(statement);
  }
  return async () => {
    await client.query("commit");
    await client.end();
  };
};
const runStatement = async (url: string, statement: string) => {
  if (url.startsWith("sqlite:")) {
    const database = new Database(url.slice("sqlite:".length));
    database.exec(statement);
    database.close();
    return;
  }

  const client = new Client(url);
  await client.connect();
  await client.query(statement);
  await client.end();
};

const backends = [
  { name: "sqlite", createEnv: () => Promise.resolve(createSqliteEnv()) },
  ...(postgresUrl ? [{ name: "postgres", createEnv: createPostgresEnv }] : []),
];

// One fixture build per target for every describe: a build takes two seconds.
// The workerd migrate.js runs from a directory without node_modules.
await buildApp(fixturePath, workerdEnv);
const d1Directory = mkdtempSync(path.join(tmpdir(), "acme-migrate-d1-"));
const d1Script = path.join(d1Directory, "migrate.js");
copyFileSync(path.join(fixturePath, "build/migrate.js"), d1Script);
// The Node build below empties build/server/, which --local reads.
const workerdBuild = mkdtempSync(path.join(tmpdir(), "acme-migrate-build-"));
cpSync(path.join(fixturePath, "build"), workerdBuild, { recursive: true });
await buildApp(fixturePath);

describe.each(backends)("migrate.js on $name", ({ createEnv }) => {
  let env: Awaited<ReturnType<typeof createEnv>>;

  beforeEach(async () => {
    env = await createEnv();
  });

  it("migrates every database to its latest", async () => {
    const run = await runMigrate(env);

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(run.stdout.trim().split("\n")).toEqual([
      "default: applying 00_0001_create_widget... done!",
      "default: applying 00_0002_create_gadget... done!",
      "default: applying 01_0001_create_gizmo... done!",
      "audit: applying 00_0001_create_entry... done!",
      "default: persisted",
      "audit: persisted",
    ]);
  });

  it.each<{ name: string; args: string[]; env: Record<string, string> }>([
    { name: "nothing set", args: [], env: {} },
    { name: "--no-color", args: ["--no-color"], env: { FORCE_COLOR: "1" } },
    { name: "NO_COLOR", args: [], env: { FORCE_COLOR: "1", NO_COLOR: "1" } },
  ])("prints no colors with $name", async ({ args, env: colorEnv }) => {
    const run = await runMigrate({ ...env, ...colorEnv }, [
      "--db",
      "audit",
      ...args,
    ]);

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(run.stdout).toBe(
      "audit: applying 00_0001_create_entry... done!\naudit: persisted\n",
    );
  });

  it("colors its output with FORCE_COLOR", async () => {
    const run = await runMigrate({ ...env, FORCE_COLOR: "1" }, [
      "--db",
      "audit",
    ]);

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(run.stdout).toBe(
      "audit: applying 00_0001_create_entry... \u001B[32mdone!\u001B[39m\naudit: \u001B[32mpersisted\u001B[39m\n",
    );
  });

  it.each([
    { from: "01", target: "00_0001_create_widget", tables: ["widget"] },
    { from: "01", target: "00_0002", tables: ["gadget", "widget"] },
    { from: "01", target: "00", tables: ["gadget", "widget"] },
    { from: "01", target: "none", tables: [] },
    { from: "none", target: "01", tables: ["gadget", "gizmo", "widget"] },
  ])("moves from $from to $target", async ({ from, target, tables }) => {
    await runMigrate(env, [from, "--db", "default"]);
    const run = await runMigrate(env, [target, "--db", "default"]);

    expect(run.code).toBe(0);
    expect(await getTables(env.DEFAULT_DATABASE_URL)).toEqual(tables);
  });

  it("exits 1 at a failing database, rolling every one back", async () => {
    const createEntry = "create table entry (id integer primary key)";
    await runStatement(env.AUDIT_DATABASE_URL, createEntry);
    const run = await runMigrate(env);

    expect(run.code).toBe(1);
    expect(run.stdout.trim().split("\n")).toEqual([
      "default: applying 00_0001_create_widget... done!",
      "default: applying 00_0002_create_gadget... done!",
      "default: applying 01_0001_create_gizmo... done!",
      "audit: applying 00_0001_create_entry... failed!",
      "default: rolled back",
      "audit: rolled back",
    ]);
    expect(run.stderr).toContain(
      'database "audit": migration failed at 00_0001_create_entry',
    );
    expect(await getTables(env.DEFAULT_DATABASE_URL)).toEqual([]);
  });

  it("exits 1 on --local, with nothing run", async () => {
    const run = await runMigrate(env, ["--local"]);

    expect(run).toMatchObject({ code: 1, stdout: "" });
    expect(run.stderr).toContain("usage: migrate.js");
    expect(run.stderr).not.toContain("--local");
    expect(await getTables(env.DEFAULT_DATABASE_URL)).toEqual([]);
  });

  it("ignores an ALLOWED_HOSTS that stops the server", async () => {
    const run = await runMigrate({ ...env, ALLOWED_HOSTS: "https://a.test" });

    expect(run).toMatchObject({ code: 0, stderr: "" });
  });

  it("exits 1 on a target without --db, with nothing run", async () => {
    const run = await runMigrate(env, ["00"]);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain("a target needs --db <name>");
    expect(await getTables(env.DEFAULT_DATABASE_URL)).toEqual([]);
  });

  it.each([
    {
      name: "02_0001_later",
      code: 1,
      output:
        "applied 02_0001_later is past this build's major 01; roll back with that later build: node build/server/migrate.js 01 --db default",
    },
    {
      name: "01_0002_newer",
      code: 0,
      output: "default: skipped, a newer build applied 01_0002_newer",
    },
  ])("exits $code with $name applied", async ({ name, code, output }) => {
    await runMigrate(env, ["--db", "default"]);
    const insert = `insert into migrations (database, name, timestamp) values ('default', '${name}', '')`;
    await runStatement(env.DEFAULT_DATABASE_URL, insert);
    const run = await runMigrate(env, ["--db", "default"]);

    expect(run.code).toBe(code);
    expect(`${run.stdout}${run.stderr}`).toContain(output);
  });

  it("waits for a migrator mid-run, then applies the rest", async () => {
    await runMigrate(env, ["none", "--db", "default"]);
    const commitOtherRun = await startOtherRun(env.DEFAULT_DATABASE_URL);
    const running = runMigrate(env, ["--db", "default"]);
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
    await commitOtherRun();
    const run = await running;

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(run.stdout.trim().split("\n")).toEqual([
      "default: applying 00_0002_create_gadget... done!",
      "default: applying 01_0001_create_gizmo... done!",
      "default: persisted",
    ]);
  });
  it("applies each migration once across concurrent processes", async () => {
    const runs = await Promise.all([runMigrate(env), runMigrate(env)]);

    expect(runs.map((run) => run.code)).toEqual([0, 0]);
    const lines = runs.flatMap((run) => run.stdout.trim().split("\n"));
    const widgetLines = lines.filter((line) => line.includes("widget"));
    expect(widgetLines).toEqual([
      "default: applying 00_0001_create_widget... done!",
    ]);
  });
});

describe.each(backends)(
  "migrate.js on $name with two names on one database",
  ({ createEnv }) => {
    it("keeps a history per name, after a merge too", async () => {
      const separate = await createEnv();
      const url = separate.DEFAULT_DATABASE_URL;
      const shared = { ...separate, AUDIT_DATABASE_URL: url };
      await runMigrate(separate, ["--db", "default"]);
      // The merge: audit's tables and history, copied into default's database.
      await runStatement(url, "create table entry (id integer primary key)");
      await runStatement(
        url,
        "insert into migrations (database, name, timestamp) values ('audit', '00_0001_create_entry', '')",
      );

      expect(await runMigrate(shared)).toEqual({
        code: 0,
        stdout:
          "default: migrations up to date\naudit: migrations up to date\n",
        stderr: "",
      });
      const revert = await runMigrate(shared, ["none", "--db", "audit"]);
      expect(revert).toMatchObject({ code: 0, stderr: "" });
      expect(await getTables(url)).toEqual(["gadget", "gizmo", "widget"]);
    });

    it("migrates both, or rolls both back", async () => {
      const separate = await createEnv();
      const url = separate.DEFAULT_DATABASE_URL;
      const shared = { ...separate, AUDIT_DATABASE_URL: url };
      await runStatement(url, "create table entry (id integer)");
      const failed = await runMigrate(shared);
      expect(failed.code).toBe(1);
      expect(failed.stdout).toContain(
        "failed!\ndefault: rolled back\naudit: rolled back\n",
      );
      expect(await getTables(url)).toEqual(["entry"]);

      await runStatement(url, "drop table entry");
      const run = await runMigrate(shared);
      expect(run).toMatchObject({ code: 0, stderr: "" });
      expect(run.stdout).toContain("default: persisted\naudit: persisted\n");
      expect(await getTables(url)).toEqual([
        "entry",
        "gadget",
        "gizmo",
        "widget",
      ]);
    });
  },
);

describe.runIf(postgresUrl)("migrate.js on one Postgres database", () => {
  it("refuses names with different schemas, with nothing run", async () => {
    const { DEFAULT_DATABASE_URL: url } = await createPostgresEnv();
    await runStatement(url, "create schema audit");
    const auditUrl = `${url}?options=-c%20search_path%3Daudit`;
    const env = { DEFAULT_DATABASE_URL: url, AUDIT_DATABASE_URL: auditUrl };
    const run = await runMigrate(env);

    expect(run).toMatchObject({ code: 1, stdout: "" });
    expect(run.stderr).toContain(
      'database "audit": not migrated\n  shares a Postgres database with "default", but not its user and schemas',
    );
    expect(run.stderr).toContain("schemas {audit}");
    expect(await getTables(url)).toEqual([]);
  });

  it("shares one database through differently spelled URLs", async () => {
    const { DEFAULT_DATABASE_URL: url } = await createPostgresEnv();
    const auditUrl = `${url}?application_name=audit`;
    const env = { DEFAULT_DATABASE_URL: url, AUDIT_DATABASE_URL: auditUrl };
    const run = await runMigrate(env);

    expect(run).toMatchObject({ code: 0, stderr: "" });
  });
});

describe("migrate.js with .env files in the app", () => {
  const envFiles = [
    ".env",
    ".env.local",
    ".env.development",
    ".env.development.local",
    ".env.production",
  ];
  const noEnv = {
    DEFAULT_DATABASE_URL: undefined,
    AUDIT_DATABASE_URL: undefined,
    NODE_ENV: undefined,
  } as unknown as Record<string, string>;
  const badEnv = "DEFAULT_DATABASE_URL=postgres://invalid.test/x";

  const writeEnvFile = (file: string, env: Record<string, string>) => {
    const lines = Object.entries(env).map(([name, value]) => {
      return `${name}=${value}`;
    });
    writeFileSync(path.join(fixturePath, file), lines.join("\n"));
  };

  afterEach(() => {
    for (const file of envFiles)
      rmSync(path.join(fixturePath, file), { force: true });
  });

  it("loads them before any other module runs", () => {
    const script = path.join(fixturePath, "build/server/migrate.js");
    const code = readFileSync(script, "utf8");
    const staticImports = code.match(/^import .*$/gmu) ?? [];

    expect(staticImports.every((line) => line.includes('"node:'))).toBe(true);
    expect(code).toMatch(/loadEnvFile[\s\S]*await import\("\.\/assets\//u);
  });

  it("reads them, run from any directory", async () => {
    writeEnvFile(".env.local", createSqliteEnv());
    const run = await runMigrate(noEnv, ["--db", "audit"]);

    expect(run).toMatchObject({ code: 0, stderr: "" });
  });

  it("lets a variable set for the run win over every file", async () => {
    writeFileSync(path.join(fixturePath, ".env.development.local"), badEnv);
    const run = await runMigrate({ ...noEnv, ...createSqliteEnv() }, [
      "--db",
      "default",
    ]);

    expect(run).toMatchObject({ code: 0, stderr: "" });
  });

  it("lets the more specific file win", async () => {
    writeFileSync(path.join(fixturePath, ".env"), badEnv);
    writeFileSync(path.join(fixturePath, ".env.local"), badEnv);
    writeFileSync(path.join(fixturePath, ".env.development"), badEnv);
    writeEnvFile(".env.development.local", createSqliteEnv());
    const run = await runMigrate(noEnv, ["--db", "default"]);

    expect(run).toMatchObject({ code: 0, stderr: "" });
  });

  it("reads .env.production, not .env.development, in production", async () => {
    writeFileSync(path.join(fixturePath, ".env.development"), badEnv);
    writeEnvFile(".env.production", createSqliteEnv());
    const env = { ...noEnv, NODE_ENV: "production" };
    const run = await runMigrate(env, ["--db", "default"]);

    expect(run).toMatchObject({ code: 0, stderr: "" });
  });
});

describe("migrate.js on sqlite with a lock held past the default", () => {
  it("waits, then migrates", async () => {
    const env = createSqliteEnv();
    await runMigrate(env, ["none", "--db", "default"]);
    const commitOtherRun = await startOtherRun(env.DEFAULT_DATABASE_URL);
    const running = runMigrate(env, ["--db", "default"]);
    // better-sqlite3 gives up after 5 s by default.
    await new Promise((resolve) => {
      setTimeout(resolve, 7000);
    });
    await commitOtherRun();
    const run = await running;

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(run.stdout).toContain("default: persisted\n");
  }, 20_000);
});

// Just what the plugin's config hook reads: no build, so no imports to resolve.
const createApp = (files: readonly string[]) => {
  const root = mkdtempSync(path.join(tmpdir(), "acme-migrate-app-"));
  const appPackage = { name: "app", version: "1.0.0" };
  writeFileSync(path.join(root, "package.json"), JSON.stringify(appPackage));
  for (const file of files) {
    const filePath = path.join(root, file);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "");
  }
  return root;
};

const runMigrateConfig = (root: string) => {
  const plugin = createMigratePlugin(["default", "audit"]);
  const config = plugin.config as (config: UserConfig) => unknown;
  return config({ root });
};

describe("the migrate plugin", () => {
  const roots: string[] = [];
  const validFiles = [
    "app/migrations/default/00_0001_create_widget.ts",
    "app/migrations/audit/00_0001_create_entry.ts",
  ];

  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it.each([
    {
      change: "a directory not in databases",
      file: "app/migrations/billing/00_0001_create_invoice.ts",
      message: "app/migrations/ entries not in databases: billing",
    },
    {
      change: "a migration above the package.json major",
      file: "app/migrations/default/02_0001_create_part.ts",
      message: "migrations above package.json major 1: 02_0001_create_part",
    },
    {
      change: "a gap in a major",
      file: "app/migrations/audit/00_0003_create_note.ts",
      message:
        "00_0003_create_note breaks the sequence: expected 00_0002 after 00_0001_create_entry",
    },
    {
      change: "a file that is not a .ts migration",
      file: "app/migrations/audit/README.md",
      message: "holds more than .ts migrations: README.md",
    },
  ])("fails the build on $change", ({ file, message }) => {
    const root = createApp([...validFiles, file]);
    roots.push(root);
    const configure = () => runMigrateConfig(root);

    expect(configure).toThrow(message);
  });

  it("adds no migrate entry without app/migrations/", () => {
    const root = createApp([]);
    roots.push(root);

    expect(runMigrateConfig(root)).toBeUndefined();
  });
});

describe("migrate.js on D1, copied out of a workerd build", () => {
  const databaseNames = ["fixture-default", "fixture-audit"];
  let server: Awaited<ReturnType<typeof startD1RestServer>>;

  const runD1Migrate = (env: Record<string, string>, args: string[] = []) => {
    return runCommand(process.execPath, [d1Script, ...args], {
      cwd: d1Directory,
      env,
    });
  };

  const getD1Tables = (name: string) => {
    const query = "select name from sqlite_master where type = 'table'";
    const rows = server.getSqlite(name).prepare(query).all() as {
      name: string;
    }[];
    return rows
      .map((row) => row.name)
      .filter((table) => !migrationTables.has(table))
      .toSorted();
  };

  // Bookmarks are random: each line shows `<bookmark>` in their place.
  const getOutputLines = (run: { stdout: string }) => {
    const lines = run.stdout.trim().split("\n");
    return lines.map((line) =>
      line.replace(/\b\d{8}-[\da-f-]{50}\b/u, "<bookmark>"),
    );
  };

  const failAudit = () => {
    server.getSqlite("fixture-audit").exec("create table entry (id integer)");
  };

  const getLockHolder = (name: string) => {
    const query = "select holder from migration_lock";
    return server.getSqlite(name).prepare(query).get();
  };

  // Killed after D1 created `gizmo`, before the run could record it.
  const killMidStep = async () => {
    await runD1Migrate(server.env, ["none", "--db", "default"]);
    // Leases end at once, in bookmarks too, instead of after 60 s.
    server.getSqlite("fixture-default").exec(`
      create trigger end_lease after update of expires_at on migration_lock
      when new.expires_at > 0
      begin
        update migration_lock set expires_at = 0;
      end`);
    const stalling = server.stallAt("fixture-default", 'create table "gizmo"');
    const { child, exiting } = startCommand(
      process.execPath,
      [d1Script, "--db", "default"],
      { cwd: d1Directory, env: server.env },
    );
    await stalling;
    child.kill("SIGKILL");
    await exiting;
  };

  const setLock = (assignments: string) => {
    const update = `update migration_lock set ${assignments}`;
    server.getSqlite("fixture-default").exec(update);
  };

  afterEach(async () => {
    await server.close();
  });

  it("waits for a held lock, then migrates", async () => {
    server = await startD1RestServer(databaseNames);
    await runD1Migrate(server.env, ["none", "--db", "default"]);
    setLock("holder = 'other-run', expires_at = unixepoch() + 60");
    const running = runD1Migrate(server.env, ["--db", "default"]);
    await new Promise((resolve) => {
      setTimeout(resolve, 1500);
    });
    const tablesWhileHeld = getD1Tables("fixture-default");
    setLock("holder = null, expires_at = null");
    const run = await running;

    expect(tablesWhileHeld).toEqual([]);
    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(getD1Tables("fixture-default")).toContain("gizmo");
  }, 15_000);

  it("restores a run killed mid-step, then completes", async () => {
    server = await startD1RestServer(databaseNames);
    await killMidStep();
    const args = ["--db", "default", "--d1-restore-on-failure"];
    const run = await runD1Migrate(server.env, args);

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(getOutputLines(run)).toEqual([
      "default: took over the expired lock of a run, which stopped while applying 01_0001_create_gizmo",
      "default: restored <bookmark>, from before that run",
      "default: took over the expired lock of a run",
      "default: restore point <bookmark>",
      "default: applying 00_0001_create_widget... done!",
      "default: applying 00_0002_create_gadget... done!",
      "default: applying 01_0001_create_gizmo... done!",
      "default: persisted",
    ]);
    expect(getLockHolder("fixture-default")).toEqual({ holder: null });
  });

  it("refuses a run killed mid-step without the flag, every time", async () => {
    server = await startD1RestServer(databaseNames);
    await killMidStep();
    const runs = [
      await runD1Migrate(server.env, ["--db", "default"]),
      await runD1Migrate(server.env, ["--db", "default"]),
    ];

    for (const run of runs) {
      expect(run.code).toBe(1);
      expect(run.stderr).toMatch(
        /a run stopped while applying 01_0001_create_gizmo, leaving it half applied; .* run: wrangler d1 time-travel restore fixture-default --bookmark=\d{8}-/u,
      );
    }
    expect(getD1Tables("fixture-default")).toContain("gizmo");
  });

  it("refuses to repeat a step that failed, until repaired", async () => {
    server = await startD1RestServer(databaseNames);
    failAudit();
    const args = ["--db", "audit"];
    const failed = await runD1Migrate(server.env, args);
    const audit = server.getSqlite("fixture-audit");
    audit.exec("drop table entry");
    const refused = await runD1Migrate(server.env, args);
    audit.exec("update migration_lock set running_name = null");
    const repaired = await runD1Migrate(server.env, args);

    expect(failed.code).toBe(1);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "a run stopped while applying 00_0001_create_entry, leaving it half applied",
    );
    expect(repaired).toMatchObject({ code: 0, stderr: "" });
  });

  it("leaves a killed run to the next one when its restore fails", async () => {
    server = await startD1RestServer(databaseNames);
    await killMidStep();
    server.breakRestore("fixture-default");
    const args = ["--db", "default", "--d1-restore-on-failure"];
    const failed = await runD1Migrate(server.env, args);
    server.fixRestore("fixture-default");
    const run = await runD1Migrate(server.env, args);

    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("Invalid property: bookmark");
    expect(run).toMatchObject({ code: 0, stderr: "" });
  });

  it("continues after a run killed once its step was recorded", async () => {
    server = await startD1RestServer(databaseNames);
    await runD1Migrate(server.env, ["--db", "default"]);
    setLock(
      "holder = 'killed', expires_at = 0, running_name = '01_0001_create_gizmo', running_direction = 'up', bookmark = 'unused'",
    );
    const run = await runD1Migrate(server.env, ["--db", "default"]);

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(run.stdout).not.toContain("restored");
    expect(getD1Tables("fixture-default")).toContain("gizmo");
  });

  it("migrates every database to its latest, then back", async () => {
    server = await startD1RestServer(databaseNames);
    const run = await runD1Migrate(server.env);

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(getOutputLines(run)).toEqual([
      "default: restore point <bookmark>",
      "default: applying 00_0001_create_widget... done!",
      "default: applying 00_0002_create_gadget... done!",
      "default: applying 01_0001_create_gizmo... done!",
      "audit: restore point <bookmark>",
      "audit: applying 00_0001_create_entry... done!",
      "default: persisted",
      "audit: persisted",
    ]);
    expect(getD1Tables("fixture-default")).toEqual([
      "gadget",
      "gizmo",
      "widget",
    ]);
    expect(getD1Tables("fixture-audit")).toEqual(["entry"]);
    expect(getD1Tables("fixture-default-old")).toEqual([]);

    const revert = await runD1Migrate(server.env, [
      "00_0001",
      "--db",
      "default",
    ]);
    expect(revert).toMatchObject({ code: 0, stderr: "" });
    expect(getD1Tables("fixture-default")).toEqual(["widget"]);
  });

  it("exits 1 at a failing database, printing how to restore each", async () => {
    server = await startD1RestServer(databaseNames);
    failAudit();
    const run = await runD1Migrate(server.env);

    expect(run.code).toBe(1);
    expect(getOutputLines(run).slice(4)).toEqual([
      "audit: restore point <bookmark>",
      "audit: applying 00_0001_create_entry... failed!",
      "default: persisted",
      "default: to undo, run: wrangler d1 time-travel restore fixture-default --bookmark=<bookmark>",
      "audit: persisted",
      "audit: to undo, run: wrangler d1 time-travel restore fixture-audit --bookmark=<bookmark>",
    ]);
    expect(getD1Tables("fixture-default")).toEqual([
      "gadget",
      "gizmo",
      "widget",
    ]);
  });

  it("restores every database with --d1-restore-on-failure", async () => {
    server = await startD1RestServer(databaseNames);
    failAudit();
    const run = await runD1Migrate(server.env, ["--d1-restore-on-failure"]);

    expect(run.code).toBe(1);
    expect(getOutputLines(run).slice(-2)).toEqual([
      "default: rolled back",
      "audit: rolled back",
    ]);
    expect(getD1Tables("fixture-default")).toEqual([]);
    expect(getD1Tables("fixture-audit")).toEqual(["entry"]);
    expect(getLockHolder("fixture-default")).toEqual({ holder: null });
    expect(getLockHolder("fixture-audit")).toEqual({ holder: null });
  });

  it("restores nothing once another run took the lock unseen", async () => {
    server = await startD1RestServer(databaseNames);
    await runD1Migrate(server.env, ["none", "--db", "default"]);
    failAudit();
    // Takes over as our last step ends, before any renewal can notice.
    server.getSqlite("fixture-default").exec(`
      create table other_run (id integer);
      create trigger take_over after update on migration_lock
      when new.running_name is null and old.running_name = '01_0001_create_gizmo'
      begin
        update migration_lock set holder = 'other-run';
        insert into other_run values (1);
      end`);
    const run = await runD1Migrate(server.env, ["--d1-restore-on-failure"]);

    expect(run.code).toBe(1);
    expect(getOutputLines(run).slice(-3)).toEqual([
      "default: persisted",
      "default: restore failed (lost the migration lock: another run took it); to undo, run: wrangler d1 time-travel restore fixture-default --bookmark=<bookmark>",
      "audit: rolled back",
    ]);
    const otherRun = server.getSqlite("fixture-default");
    expect(otherRun.prepare("select id from other_run").all()).toEqual([
      { id: 1 },
    ]);
    expect(getLockHolder("fixture-default")).toEqual({ holder: "other-run" });
  });

  it("restores nothing when D1 does not confirm the lock", async () => {
    server = await startD1RestServer(databaseNames);
    server.muteAfter("fixture-default", 'create table "gizmo"');
    const run = await runD1Migrate(server.env, ["--d1-restore-on-failure"]);

    expect(run.code).toBe(1);
    expect(getOutputLines(run).slice(-2)).toEqual([
      "default: persisted",
      "default: restore failed (could not confirm the migration lock); to undo, run: wrangler d1 time-travel restore fixture-default --bookmark=<bookmark>",
    ]);
    expect(getD1Tables("fixture-default")).toContain("gizmo");
  });

  it("prints how to restore a database whose restore failed", async () => {
    server = await startD1RestServer(databaseNames);
    failAudit();
    server.breakRestore("fixture-default");
    const run = await runD1Migrate(server.env, ["--d1-restore-on-failure"]);

    expect(run.code).toBe(1);
    expect(getOutputLines(run).slice(-3)).toEqual([
      "default: persisted",
      "default: restore failed (D1 answered 400: 7500: Invalid property: bookmark); to undo, run: wrangler d1 time-travel restore fixture-default --bookmark=<bookmark>",
      "audit: rolled back",
    ]);
  });

  it.each([
    {
      name: "without CLOUDFLARE_API_TOKEN",
      env: { CLOUDFLARE_API_TOKEN: "" },
      error: "CLOUDFLARE_API_TOKEN is not set",
    },
    {
      name: "on a token D1 refuses",
      env: { CLOUDFLARE_API_TOKEN: "wrong" },
      error: "D1 answered 403: 7500: Authentication error",
    },
  ])("exits 1 $name, with nothing run", async ({ env, error }) => {
    server = await startD1RestServer(databaseNames);
    const run = await runD1Migrate({ ...server.env, ...env });

    expect(run.code).toBe(1);
    expect(run.stderr).toBe(`database "default": not migrated\n  ${error}\n`);
    expect(getD1Tables("fixture-default")).toEqual([]);
  });

  it("exits 1 naming a database no deploy has created", async () => {
    server = await startD1RestServer(["fixture-audit", "fixture-default-v2"]);
    const run = await runD1Migrate(server.env);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain(
      "no D1 database named fixture-default: a deploy creates it",
    );
  });
});

// An app holding the workerd build, its bindings set to reach the account.
const createLocalApp = () => {
  const root = mkdtempSync(path.join(tmpdir(), "acme-migrate-local-"));
  copyFileSync(
    path.join(fixturePath, "package.json"),
    path.join(root, "package.json"),
  );
  symlinkSync(modulesPath, path.join(root, "node_modules"));
  cpSync(workerdBuild, path.join(root, "build"), { recursive: true });

  const configPath = path.join(root, "build/server/wrangler.json");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    d1_databases: object[];
  };
  const remoteDatabases = config.d1_databases.map((entry) => {
    return { ...entry, remote: true };
  });
  const remoteConfig = { ...config, d1_databases: remoteDatabases };
  writeFileSync(configPath, JSON.stringify(remoteConfig));
  return root;
};

describe("migrate.js --local in a workerd build", () => {
  let root = "";
  let server: Awaited<ReturnType<typeof startD1RestServer>>;

  // From another directory, with variables that reach the fake account.
  const runLocal = (args: string[] = []) => {
    const script = path.join(root, "build/migrate.js");
    const command = [script, "--local", ...args];
    const options = { cwd: tmpdir(), env: server.env };
    return runCommand(process.execPath, command, options);
  };

  const runShell = (command: string) => {
    const bin = path.join(root, "node_modules/.bin");
    const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    return runCommand("sh", ["-c", command], { cwd: root, env });
  };

  const executeSql = (binding: string, statement: string) => {
    const options =
      "--local --config build/server/wrangler.json --persist-to .wrangler/state";
    return runShell(
      `wrangler d1 execute ${binding} ${options} --command "${statement}"`,
    );
  };

  beforeEach(async () => {
    root = createLocalApp();
    server = await startD1RestServer(["fixture-default", "fixture-audit"]);
  });

  afterEach(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("migrates the app's local databases, never the account's", async () => {
    const run = await runLocal();
    const rerun = await runLocal();
    const revert = await runLocal(["00_0001", "--db", "default"]);
    const kept = await executeSql("DEFAULT_DB", "select * from widget");
    const dropped = await executeSql("DEFAULT_DB", "select * from gadget");

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(run.stdout.trim().split("\n")).toEqual([
      "default: applying 00_0001_create_widget... done!",
      "default: applying 00_0002_create_gadget... done!",
      "default: applying 01_0001_create_gizmo... done!",
      "audit: applying 00_0001_create_entry... done!",
      "default: persisted",
      "audit: persisted",
    ]);
    expect(rerun).toEqual({
      code: 0,
      stdout: "default: migrations up to date\naudit: migrations up to date\n",
      stderr: "",
    });
    expect(revert).toMatchObject({ code: 0, stderr: "" });
    expect(kept.code).toBe(0);
    expect(dropped.code).toBe(1);
    expect(server.getRequestCount()).toBe(0);
  }, 30_000);

  it("refuses to repeat a failed step, until its command is run", async () => {
    await executeSql("AUDIT_DB", "create table entry (id integer)");
    const failed = await runLocal(["--db", "audit"]);
    const refused = await runLocal(["--db", "audit"]);
    await executeSql("AUDIT_DB", "drop table entry");
    const command = /(wrangler d1 execute .*null"); or/u.exec(refused.stderr);
    const repair = await runShell(command?.[1] ?? "no-command");
    const repaired = await runLocal(["--db", "audit"]);

    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain("applying 00_0001_create_entry... failed!");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "a run stopped while applying 00_0001_create_entry, leaving it half applied",
    );
    expect(repair.code).toBe(0);
    expect(repaired).toMatchObject({ code: 0, stderr: "" });
    expect(server.getRequestCount()).toBe(0);
  }, 30_000);

  it("refuses --d1-restore-on-failure", async () => {
    const run = await runLocal(["--d1-restore-on-failure"]);

    expect(run).toMatchObject({ code: 1, stdout: "" });
    expect(run.stderr).toContain("local D1 has no Time Travel");
    expect(server.getRequestCount()).toBe(0);
  });

  it("exits 1 when local D1 cannot start", async () => {
    // A file where the databases' directory goes.
    writeFileSync(path.join(root, ".wrangler"), "");
    const run = await runLocal();

    expect(run).toMatchObject({ code: 1, stdout: "" });
    expect(run.stderr).toContain("ENOTDIR");
    expect(server.getRequestCount()).toBe(0);
  });
});

describe("rebuildTable() in a workerd build", () => {
  it("rebuilds over REST, then back", async () => {
    const root = path.join(fixturePath, "../rebuild-table");
    await buildApp(root, workerdEnv);
    const server = await startD1RestServer(["fixture-default"]);
    const script = path.join(root, "build/migrate.js");
    const run = await runCommand(process.execPath, [script], {
      env: server.env,
    });
    const sqlite = server.getSqlite("fixture-default");
    const players = sqlite.prepare("select name from player_names").all();
    const revert = await runCommand(
      process.execPath,
      [script, "00_0001", "--db", "default"],
      { env: server.env },
    );
    await server.close();

    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(run.stdout).toContain(
      "default: applying 00_0002_require_player_name... rebuilding player, game... done!\n",
    );
    expect(players).toEqual([{ name: "played" }, { name: "unknown" }]);
    expect(revert).toMatchObject({ code: 0, stderr: "" });
  }, 60_000);
});

describe("the migrate build", () => {
  it.each([
    { target: "node", env: {} },
    { target: "workerd", env: workerdEnv },
  ])(
    "fails on $target when a migration reaches @acme/app/db",
    async ({ env }) => {
      const root = path.join(fixturePath, "../migration-imports-db");
      const building = buildApp(root, env);

      await expect(building).rejects.toThrow(
        "migrations must use the db passed to up and down, never @acme/app/db:",
      );
      await expect(building).rejects.toThrow(
        "app/migrations/default/00_0001_create_player.ts imports @acme/app/db",
      );
      await expect(building).rejects.toThrow(
        "app/migrations/default/00_0002_backfill_player.ts imports app/players.ts imports @acme/app/db",
      );
    },
    60_000,
  );
});
