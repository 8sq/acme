import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const modulesPath = path.join(import.meta.dirname, "../node_modules");
const pluginPath = path.join(import.meta.dirname, "index.ts");
const workerPath = path.join(
  import.meta.dirname,
  "../../workerd/src/worker.ts",
);

const createTable = (table: string) => `
  export const up = (db) =>
    db.schema.createTable("${table}").addColumn("id", "integer").execute();
  export const down = (db) => db.schema.dropTable("${table}").execute();`;

// Both test files run this: the second fails if they share a database.
const insertWidget = `
  import { env } from "cloudflare:workers";
  import { expect, it } from "vitest";
  it("starts with an empty table", async () => {
    await env.DEFAULT_DB.prepare("insert into widget values (1)").run();
    const { results } = await env.DEFAULT_DB.prepare("select * from widget").all();
    expect(results).toHaveLength(1);
  });`;

const appFiles = {
  "package.json": JSON.stringify({
    name: "app",
    version: "0.1.0",
    type: "module",
  }),
  "vite.config.ts": `
    import acme from ${JSON.stringify(pluginPath)};
    export default {
      plugins: [acme({ databases: ["default"] })],
      test: { setupFiles: ["app/seed.ts"] },
    };`,
  "wrangler.jsonc": JSON.stringify({
    name: "app",
    main: workerPath,
    compatibility_date: "2026-10-12",
  }),
  // Fails unless the migrations ran before it.
  "app/seed.ts": `
    import { env } from "cloudflare:workers";
    await env.DEFAULT_DB.prepare("select * from widget").all();`,
  "app/first.test.ts": insertWidget,
  "app/second.test.ts": insertWidget,
  "app/migrations/default/00_0001_create_widget.ts": createTable("widget"),
};

describe("app tests", () => {
  let root = "";

  const writeAppFile = (file: string, content: string) => {
    const filePath = path.join(root, file);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  };

  const runTests = () => {
    const vitestPath = path.join(modulesPath, "vitest/vitest.mjs");
    const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: undefined };
    const options = { cwd: root, env, encoding: "utf8" as const };
    return spawnSync(process.execPath, [vitestPath, "run"], options);
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "acme-vitest-"));
    symlinkSync(modulesPath, path.join(root, "node_modules"));
    for (const [file, content] of Object.entries(appFiles)) {
      writeAppFile(file, content);
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("start migrated, each file with its own databases", () => {
    const run = runTests();

    expect(run.stderr).toBe("");
    expect(run.stdout).toMatch(/Tests +2 passed/u);
  }, 60_000);

  it("run a migration added since the last run, naming it if it fails", () => {
    const before = runTests();
    const broken = createTable("widget");
    writeAppFile("app/migrations/default/00_0002_broken.ts", broken);
    const after = runTests();

    expect(before.status).toBe(0);
    expect(after.status).toBe(1);
    expect(after.stderr).toContain("migration failed at 00_0002_broken");
  }, 60_000);
});
