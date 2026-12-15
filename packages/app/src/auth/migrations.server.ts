import { batch, type MigrationDb, sql } from "../db/migrate.server.ts";

/**
 * Creates `users`, `logins` and `sessions`.
 *
 * Never changes once shipped: later changes are new exports.
 */
export const createAuth = {
  // One batch: D1 has no transactions, so a failure would keep earlier tables.
  up: async (db: MigrationDb) => {
    const createUsers = db.schema
      .createTable("users")
      .addColumn("id", "text", (column) => column.notNull().primaryKey())
      .addColumn("name", "text")
      .addColumn("email", "text")
      .addColumn("created_at", "text", (column) => column.notNull());
    const createLogins = db.schema
      .createTable("logins")
      .addColumn("provider", "text", (column) => column.notNull())
      .addColumn("subject", "text", (column) => column.notNull())
      .addColumn("user_id", "text", (column) => {
        return column.notNull().references("users.id").onDelete("cascade");
      })
      .addPrimaryKeyConstraint("logins_pkey", ["provider", "subject"]);
    const createSessions = db.schema
      .createTable("sessions")
      .addColumn("id", "text", (column) => column.notNull().primaryKey())
      .addColumn("user_id", "text", (column) => {
        return column.notNull().references("users.id").onDelete("cascade");
      })
      .addColumn("created_at", "text", (column) => column.notNull())
      // The length of toISOString(): other formats would compare out of order.
      .addColumn("expires_at", "text", (column) => {
        return column.notNull().check(sql`length(expires_at) = 24`);
      });

    const indexLoginUsers = db.schema
      .createIndex("logins_user_id_idx")
      .on("logins")
      .column("user_id");
    const indexSessionUsers = db.schema
      .createIndex("sessions_user_id_idx")
      .on("sessions")
      .column("user_id");
    const indexSessionExpiries = db.schema
      .createIndex("sessions_expires_at_idx")
      .on("sessions")
      .column("expires_at");

    await batch(db, [
      createUsers.compile(),
      createLogins.compile(),
      createSessions.compile(),
      indexLoginUsers.compile(),
      indexSessionUsers.compile(),
      indexSessionExpiries.compile(),
    ]);
  },
  down: async (db: MigrationDb) => {
    await batch(db, [
      db.schema.dropTable("sessions").compile(),
      db.schema.dropTable("logins").compile(),
      db.schema.dropTable("users").compile(),
    ]);
  },
};
