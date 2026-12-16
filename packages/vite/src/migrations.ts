import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  checkMigrationNames,
  compareMigrationNames,
  getMigrationMajor,
} from "@acme/shared/rules";
import { readAppPackage } from "./utils.ts";

// Dotfiles are editor and OS litter, never migrations.
const readVisibleEntries = (directory: string) => {
  const entries = readdirSync(directory, { withFileTypes: true });
  return entries.filter((entry) => !entry.name.startsWith("."));
};

const checkMajors = (names: readonly string[], appMajor: number) => {
  const newer = names.filter((name) => getMigrationMajor(name) > appMajor);
  if (newer.length > 0) {
    const list = newer.join(", ");
    const message = `migrations above package.json major ${appMajor}: ${list}`;
    throw new Error(message);
  }
};

const readDatabaseMigrations = (directory: string, appMajor: number) => {
  const entries = readVisibleEntries(directory);
  const strays = entries.filter((entry) => {
    return !entry.isFile() || !entry.name.endsWith(".ts");
  });
  if (strays.length > 0) {
    const list = strays.map((entry) => entry.name).join(", ");
    const message = `${directory} holds more than .ts migrations: ${list}`;
    throw new Error(message);
  }

  const names = entries.map((entry) => entry.name.slice(0, -".ts".length));
  checkMigrationNames(names);
  checkMajors(names, appMajor);
  return names.toSorted(compareMigrationNames);
};

export const readAppMajor = (root: string) => {
  return Number(readAppPackage(root).version.split(".", 1)[0]);
};

// Undefined without app/migrations/: the build then emits no migrate.js.
export const readMigrations = (root: string, databases: readonly string[]) => {
  const migrationsPath = path.join(root, "app", "migrations");
  if (!existsSync(migrationsPath)) return;

  const entries = readVisibleEntries(migrationsPath);
  const strays = entries.filter((entry) => {
    return !entry.isDirectory() || !databases.includes(entry.name);
  });
  if (strays.length > 0) {
    const list = strays.map((entry) => entry.name).join(", ");
    const message = `app/migrations/ entries not in databases: ${list}`;
    throw new Error(message);
  }

  const appMajor = readAppMajor(root);
  const directories = entries.map((entry) => entry.name);
  const migrations = directories.map((name) => {
    const directory = path.join(migrationsPath, name);
    const names = readDatabaseMigrations(directory, appMajor);
    return { name, directory, names };
  });
  return migrations;
};

export type DatabaseMigrations = NonNullable<ReturnType<typeof readMigrations>>;

export const createMigrationImports = (migrations: DatabaseMigrations) => {
  const imports: string[] = [];
  const entries = migrations.map(({ name, directory, names }) => {
    const fields = names.map((migration) => {
      const file = path.join(directory, `${migration}.ts`);
      const binding = `migration${imports.length}`;
      imports.push(`import * as ${binding} from ${JSON.stringify(file)};`);
      return `${JSON.stringify(migration)}: ${binding}`;
    });
    return `${JSON.stringify(name)}: { ${fields.join(", ")} }`;
  });
  return { imports, record: `{ ${entries.join(", ")} }` };
};
