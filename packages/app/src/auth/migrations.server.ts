import { type MigrationDb, sql } from "../db/migrate.server.ts";

/**
 * Creates `acme_user`, `acme_login` and `acme_session`.
 *
 * Never changes once shipped: later changes are new exports.
 */
export const createAuth = {
  up: async (db: MigrationDb) => {
    await db.schema
      .createTable("acme_user")
      .addColumn("id", "text", (column) => column.notNull().primaryKey())
      .addColumn("name", "text")
      .addColumn("email", "text")
      .addColumn("created_at", "text", (column) => column.notNull())
      .execute();
    await db.schema
      .createTable("acme_login")
      .addColumn("provider", "text", (column) => column.notNull())
      .addColumn("subject", "text", (column) => column.notNull())
      .addColumn("user_id", "text", (column) => {
        return column.notNull().references("acme_user.id").onDelete("cascade");
      })
      .addPrimaryKeyConstraint("acme_login_pkey", ["provider", "subject"])
      .execute();
    await db.schema
      .createTable("acme_session")
      .addColumn("id", "text", (column) => column.notNull().primaryKey())
      .addColumn("user_id", "text", (column) => {
        return column.notNull().references("acme_user.id").onDelete("cascade");
      })
      .addColumn("created_at", "text", (column) => column.notNull())
      // The length of toISOString(): other formats would compare out of order.
      .addColumn("expires_at", "text", (column) => {
        return column.notNull().check(sql`length(expires_at) = 24`);
      })
      .execute();

    await db.schema
      .createIndex("acme_login_user_id_idx")
      .on("acme_login")
      .column("user_id")
      .execute();
    await db.schema
      .createIndex("acme_session_user_id_idx")
      .on("acme_session")
      .column("user_id")
      .execute();
    await db.schema
      .createIndex("acme_session_expires_at_idx")
      .on("acme_session")
      .column("expires_at")
      .execute();
  },
  down: async (db: MigrationDb) => {
    await db.schema.dropTable("acme_session").execute();
    await db.schema.dropTable("acme_login").execute();
    await db.schema.dropTable("acme_user").execute();
  },
};
