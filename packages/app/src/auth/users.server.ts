import { type Kysely, sql } from "kysely";
import { batch, getDb } from "../db/index.server.ts";

/**
 * The `users` table, for an app to list in `Databases` and join to.
 */
export interface UserTable {
  id: string;
  name: string | null;
  email: string | null;
  created_at: string;
}

export interface PasswordAccountTable {
  user_id: string;
  username: string;
  email: string;
  email_verified_at: string | null;
  password_hash: string;
  generation: number;
  updated_at: string;
}

interface AuthTables {
  users: UserTable;
  password_accounts: PasswordAccountTable;
  logins: { provider: string; subject: string; user_id: string };
  sessions: {
    id: string;
    user_id: string;
    created_at: string;
    expires_at: string;
  };
}

// `never` fits whatever the app declares in `Databases`, even nothing.
export const getAuthDb = () => {
  return getDb("default" as never) as unknown as Kysely<AuthTables>;
};

export interface User {
  id: string;
  name: string | null;
  email: string | null;
}

export interface Login {
  provider: string;
  /**
   * The provider's permanent id for the user, never an email.
   */
  subject: string;
  name?: string;
  email?: string;
}

// Postgres cannot infer a parameter's type in a select list.
export const asText = (value: string | null = null) => {
  return sql<string>`cast(${value} as text)`;
};

/**
 * The user behind a login, created on their first one.
 *
 * Updates the name and email; an omitted one keeps its value.
 */
export const findOrCreateUser = async (login: Login): Promise<User> => {
  // Every login with an empty subject would share one user.
  if (login.provider === "" || login.subject === "") {
    throw new Error("a login needs a provider and a subject");
  }

  const db = getAuthDb();
  const id = asText(crypto.randomUUID());
  const provider = asText(login.provider);
  const subject = asText(login.subject);
  const name = asText(login.name);
  const email = asText(login.email);
  const createdAt = asText(new Date().toISOString());

  const knownUserId = db
    .selectFrom("logins")
    .select("user_id")
    .where("provider", "=", login.provider)
    .where("subject", "=", login.subject);
  const isFirstLogin = sql<boolean>`not exists ${knownUserId}`;
  const insertUser = sql`
    insert into users (id, name, email, created_at)
    select ${id}, ${name}, ${email}, ${createdAt} where ${isFirstLogin}`;
  const insertLogin = sql`
    insert into logins (provider, subject, user_id)
    select ${provider}, ${subject}, ${id} where ${isFirstLogin}`;
  const updateUser = db
    .updateTable("users")
    .set({
      name: sql`coalesce(${name}, name)`,
      email: sql`coalesce(${email}, email)`,
    })
    .where("id", "=", knownUserId)
    .returning(["id", "name", "email"]);

  const [, , updated] = await batch(db, [
    insertUser.compile(db),
    insertLogin.compile(db),
    updateUser.compile(),
  ]);
  const [user] = updated.rows;
  if (!user) throw new Error("the login has no user");

  return user;
};

// Never creates: a silent sign-in must not make an account.
export const findUserId = async ({ provider, subject }: Login) => {
  const row = await getAuthDb()
    .selectFrom("logins")
    .select("user_id")
    .where("provider", "=", provider)
    .where("subject", "=", subject)
    .executeTakeFirst();
  return row?.user_id ?? null;
};
