import { batch, getDbKind } from "#runtime/db";
import { getSqlTokens, replaceSqlTokens } from "@acme/shared/sql";
import { CompiledQuery, type CreateTableBuilder, sql } from "kysely";
import type { MigrationDb } from "./migrate.server.ts";

// SQLite names ignore ASCII case only.
const foldCase = (name: string) => {
  return name.replaceAll(/[A-Z]+/gu, (letters) => letters.toLowerCase());
};

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;
const quoteText = (text: string) => `'${text.replaceAll("'", "''")}'`;

// The folded name a token stands for, whichever of SQLite's quotes it has.
const readName = (token: string) => {
  const [quote = ""] = token;
  if (quote === "[") return foldCase(token.slice(1, -1));
  if (!"\"'`".includes(quote)) return foldCase(token);

  return foldCase(token.slice(1, -1).replaceAll(quote.repeat(2), quote));
};

const isReference = (tokens: readonly string[], index: number) => {
  return tokens[index - 1]?.toLowerCase() === "references";
};

const getReferences = (createSql: string) => {
  const tokens = getSqlTokens(createSql);
  const names = tokens.filter((_token, index) => isReference(tokens, index));
  return new Set(names.map((token) => readName(token)));
};

const getNewName = (name: string) => `acme_new_${name}`;

// Renames the created table, `references` and `table.column`, nothing else:
// a column may share a table's name. SQLite stores `CREATE TABLE <name>`.
const renameTables = (
  createSql: string,
  names: ReadonlyMap<string, string>,
) => {
  const tokens = getSqlTokens(createSql);
  return replaceSqlTokens(createSql, (token, index) => {
    const isTable =
      index === 2 || isReference(tokens, index) || tokens[index + 1] === ".";
    const name = isTable ? names.get(readName(token)) : undefined;
    return name === undefined ? token : quoteName(getNewName(name));
  });
};

const hasAutoincrement = (createSql: string) => {
  return getSqlTokens(createSql).some((token) => {
    return token.toLowerCase() === "autoincrement";
  });
};

interface SchemaObject {
  type: "table" | "index" | "trigger" | "view";
  name: string;
  tableName: string;
  sql: string;
}

// In creation order. Automatic indexes have no SQL: their table makes them.
const readSchema = async (db: MigrationDb) => {
  const { rows } = await sql<SchemaObject>`
    select type, name, tbl_name as "tableName", sql from sqlite_master
    where sql is not null order by rowid`.execute(db);
  return rows.filter(({ name }) => !/^(?:sqlite_|_cf_)/iu.test(name));
};

interface Table {
  name: string;
  oldSql: string;
  newSql: string;
  references: ReadonlySet<string>;
}

const findReferencing = (tables: readonly Table[], targetName: string) => {
  const found = new Set(tables.filter(({ name }) => name === targetName));
  // A Set's loop also visits what it gains while looping.
  for (const { name } of found) {
    for (const table of tables) {
      if (table.references.has(foldCase(name))) found.add(table);
    }
  }
  return [...found];
};

// Referenced tables first, so each copy finds the rows it points at.
const orderByReferences = (tables: readonly Table[]): Table[] => {
  if (tables.length === 0) return [];

  const waiting = tables.filter((table) => {
    return tables.some((other) => {
      return other !== table && table.references.has(foldCase(other.name));
    });
  });
  if (waiting.length === tables.length) {
    const list = waiting.map(({ name }) => name).join(", ");
    throw new Error(`cannot rebuild tables in a reference cycle: ${list}`);
  }
  const ready = tables.filter((table) => !waiting.includes(table));
  return [...ready, ...orderByReferences(waiting)];
};

const readColumns = async (db: MigrationDb, table: string) => {
  const pragma = sql<{ name: string; hidden: number }>`
    pragma table_xinfo(${sql.id(table)})`;
  const { rows } = await pragma.execute(db);
  return rows.map(({ name, hidden }) => ({ name, isGenerated: hidden !== 0 }));
};

// `source.` matters: SQLite may read an unknown "name" as a string.
const createCopy = async (
  db: MigrationDb,
  table: string,
  newShape?: { columns: readonly string[]; copy?: string },
) => {
  const oldColumns = await readColumns(db, table);
  const stored = oldColumns.filter(({ isGenerated }) => !isGenerated);
  const oldNames = new Set(oldColumns.map(({ name }) => foldCase(name)));
  const { copy, columns = stored.map(({ name }) => name) } = newShape ?? {};
  const copied = columns.filter((column) => {
    return copy !== undefined || oldNames.has(foldCase(column));
  });

  const names = copied.map((column) => quoteName(column));
  const values = names.map((name) => `source.${name}`);
  // The line break ends a `--` comment in `copy`.
  const source = copy === undefined ? quoteName(table) : `(${copy}\n)`;
  const target = quoteName(getNewName(table));
  return `insert into ${target} (${names.join(", ")}) select ${values.join(", ")} from ${source} as source`;
};

// Without this, AUTOINCREMENT would reuse the ids of deleted last rows.
const createSequenceCopy = ({ name, oldSql, newSql }: Table) => {
  if (!hasAutoincrement(oldSql) || !hasAutoincrement(newSql)) return [];

  const newName = quoteText(getNewName(name));
  return [
    `delete from sqlite_sequence where name = ${newName}`,
    `insert into sqlite_sequence (name, seq) select ${newName}, seq from sqlite_sequence where name = ${quoteText(name)}`,
  ];
};

const createStatements = (
  schema: readonly SchemaObject[],
  tables: readonly Table[],
  copies: ReadonlyMap<string, string>,
) => {
  // SQLite checks every view and trigger on a rename, whatever its table.
  const triggers = schema.filter(({ type }) => type === "trigger");
  const views = schema.filter(({ type }) => type === "view");
  const names = new Map(tables.map(({ name }) => [foldCase(name), name]));
  const recreated = schema.filter(({ type, tableName }) => {
    return type === "index" ? names.has(foldCase(tableName)) : type !== "table";
  });
  return [
    ...triggers.map(({ name }) => `drop trigger ${quoteName(name)}`),
    ...views.map(({ name }) => `drop view ${quoteName(name)}`),
    ...tables.flatMap((table) => {
      const createTable = renameTables(table.newSql, names);
      const copy = copies.get(table.name) ?? "";
      return [createTable, copy, ...createSequenceCopy(table)];
    }),
    // Referencing tables first: a referenced one cannot be dropped.
    ...tables.toReversed().map(({ name }) => `drop table ${quoteName(name)}`),
    ...tables.map(({ name }) => {
      const newName = quoteName(getNewName(name));
      return `alter table ${newName} rename to ${quoteName(name)}`;
    }),
    ...recreated.map((object) => object.sql),
  ];
};

type RebuildListener = (tables: readonly string[]) => void;
const listeners = new WeakMap<MigrationDb, RebuildListener>();

export const setRebuildListener = (
  db: MigrationDb,
  listener: RebuildListener,
) => {
  listeners.set(db, listener);
};

/**
 * The new shape of a table for `rebuildTable()`, and how to fill it.
 */
export interface TableRebuild {
  /**
   * Adds every column and constraint of the new shape, kept ones included.
   */
  create: (
    // oxlint-disable-next-line typescript/no-explicit-any -- as MigrationDb
    table: CreateTableBuilder<any, any>,
    // oxlint-disable-next-line typescript/no-explicit-any -- as MigrationDb
  ) => CreateTableBuilder<any, any>;
  /**
   * A `select` naming every new column. Defaults to the columns both have.
   */
  copy?: string;
}

const createShape = (
  db: MigrationDb,
  table: string,
  create: TableRebuild["create"],
) => {
  const builder = create(db.schema.createTable(table));
  const { columns } = builder.toOperationNode();
  const stored = columns.filter(({ generated }) => generated === undefined);
  return {
    sql: builder.compile().sql,
    columns: stored.map(({ column }) => column.column.name),
  };
};

const readTables = (
  schema: readonly SchemaObject[],
  targetName: string,
  targetSql: string,
) => {
  const tables = schema.filter(({ type }) => type === "table");
  return tables.map(({ name, sql: oldSql }): Table => {
    const newSql = name === targetName ? targetSql : oldSql;
    // Both shapes: the old one orders the drops, the new one the copies.
    const references = getReferences(oldSql).union(getReferences(newSql));
    return { name, oldSql, newSql, references };
  });
};

/**
 * Changes what SQLite and D1 cannot alter: a column's type or constraints.
 *
 * Rebuilds every table that references it too, all atomically.
 * Indexes, triggers and views come back as they were: first drop any that the
 * new shape breaks.
 */
export const rebuildTable = async (
  db: MigrationDb,
  table: string,
  { create, copy }: TableRebuild,
) => {
  if (getDbKind(db) === "postgres") {
    throw new Error("rebuildTable() is for SQLite and D1: use alterTable()");
  }

  const schema = await readSchema(db);
  const oldTable = schema.find(({ type, name }) => {
    return type === "table" && foldCase(name) === foldCase(table);
  });
  if (oldTable === undefined) throw new Error(`no table "${table}" to rebuild`);

  const { name: targetName } = oldTable;
  const shape = createShape(db, targetName, create);
  const tables = readTables(schema, targetName, shape.sql);
  const referencing = findReferencing(tables, targetName);
  const rebuilt = orderByReferences(referencing);
  const copies = new Map<string, string>();
  for (const { name } of rebuilt) {
    const newShape = name === targetName ? { ...shape, copy } : undefined;
    // oxlint-disable-next-line no-await-in-loop -- one connection anyway
    copies.set(name, await createCopy(db, name, newShape));
  }

  listeners.get(db)?.(rebuilt.map(({ name }) => name));
  const statements = createStatements(schema, rebuilt, copies);
  const queries = statements.map((statement) => CompiledQuery.raw(statement));
  await batch(db, queries);
};
