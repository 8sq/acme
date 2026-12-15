import { type MigrationDb, rebuildTable } from "@acme/app/migrate";

export const up = async (db: MigrationDb) => {
  await rebuildTable(db, "player", {
    create: (table) => {
      return table
        .addColumn("id", "integer", (column) => column.primaryKey())
        .addColumn("name", "text", (column) => column.notNull());
    },
    copy: "select id, coalesce(name, 'unknown') as name from player",
  });
};

export const down = async (db: MigrationDb) => {
  await rebuildTable(db, "player", {
    create: (table) => {
      return table
        .addColumn("id", "integer", (column) => column.primaryKey())
        .addColumn("name", "text");
    },
  });
};
