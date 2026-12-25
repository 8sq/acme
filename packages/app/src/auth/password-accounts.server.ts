import { type CompiledQuery, sql } from "kysely";
import { batch } from "../db/index.server.ts";
import { startSessionIf } from "./sessions.server.ts";
import { asText, getAuthDb } from "./users.server.ts";

export interface PasswordAccount {
  userId: string;
  username: string;
  email: string;
  passwordHash: string;
  generation: number;
}

// A new account's generation; each password change adds one.
export const firstGeneration = 1;

export const getNextGeneration = ({ generation }: { generation: number }) => {
  return generation + 1;
};

export type TakenField = "username" | "email";

type Creation =
  | { userId: string; taken: [] }
  | { userId: null; taken: [TakenField, ...TakenField[]] };

// Username and email arrive normalized: lowercase, as stored.
const findHolders = async (username: string, email: string) => {
  return getAuthDb()
    .selectFrom("password_accounts")
    .select(["user_id", "username", "email"])
    .where((builder) => {
      return builder.or([
        builder("username", "=", username),
        builder("email", "=", email),
      ]);
    })
    .execute();
};

// Each insert runs only while the username and email are both free.
const createInserts = (
  userId: string,
  username: string,
  email: string,
  passwordHash: string,
) => {
  const db = getAuthDb();
  const taken = db
    .selectFrom("password_accounts")
    .select("user_id")
    .where((builder) => {
      return builder.or([
        builder("username", "=", username),
        builder("email", "=", email),
      ]);
    });
  const isFree = sql<boolean>`not exists ${taken}`;
  const [id, name, mail, provider, hash, now] = [
    userId,
    username,
    email,
    "password",
    passwordHash,
    new Date().toISOString(),
  ].map((value) => asText(value));
  const insertUser = sql`
    insert into users (id, name, email, created_at)
    select ${id}, ${name}, null, ${now} where ${isFree}`;
  const insertLogin = sql`
    insert into logins (provider, subject, user_id)
    select ${provider}, ${id}, ${id} where ${isFree}`;
  const insertAccount = sql<{ user_id: string }>`
    insert into password_accounts
      (user_id, username, email, password_hash, generation, updated_at)
    select ${id}, ${name}, ${mail}, ${hash}, cast(${sql.lit(firstGeneration)} as integer), ${now}
    where ${isFree} returning user_id`;
  return [
    insertUser.compile(db),
    insertLogin.compile(db),
    insertAccount.compile(db),
  ] as const;
};

// Null when the batch wrote nothing and nobody holds either field any more.
const tryCreate = async (
  userId: string,
  username: string,
  email: string,
  passwordHash: string,
): Promise<Creation | null> => {
  const inserts = createInserts(userId, username, email, passwordHash);
  let batchError: unknown = null;
  try {
    const [, , inserted] = await batch(getAuthDb(), inserts);
    if (inserted.rows.length > 0) return { userId, taken: [] };
  } catch (error) {
    // A racing sign-up broke a unique constraint: drivers word it apart.
    batchError = error;
  }

  // A batch that committed before its reply was lost wrote this user id.
  const holders = await findHolders(username, email);
  if (holders.some((holder) => holder.user_id === userId)) {
    return { userId, taken: [] };
  }

  const taken: TakenField[] = [];
  if (holders.some((holder) => holder.username === username)) {
    taken.push("username");
  }
  if (holders.some((holder) => holder.email === email)) taken.push("email");
  const [first, ...rest] = taken;
  if (first) return { userId: null, taken: [first, ...rest] };
  if (batchError !== null) {
    const message = "creating a password account failed";
    throw new Error(message, { cause: batchError });
  }

  return null;
};

// The username becomes the user's name. Null id: `taken` names the clashes.
export const createPasswordAccount = async (
  username: string,
  email: string,
  passwordHash: string,
): Promise<Creation> => {
  const userId = crypto.randomUUID();
  // Once more when the account in the way was deleted before the re-read.
  const created =
    (await tryCreate(userId, username, email, passwordHash)) ??
    (await tryCreate(userId, username, email, passwordHash));
  if (!created) throw new Error("the sign-up kept meeting deleted accounts");

  return created;
};

const accountColumns = [
  "user_id",
  "username",
  "email",
  "password_hash",
  "generation",
] as const;

const toAccount = (row: {
  user_id: string;
  username: string;
  email: string;
  password_hash: string;
  generation: number;
}): PasswordAccount => {
  return {
    userId: row.user_id,
    username: row.username,
    email: row.email,
    passwordHash: row.password_hash,
    generation: row.generation,
  };
};

export const findPasswordAccount = async (identifier: string) => {
  const column = identifier.includes("@") ? "email" : "username";
  const row = await getAuthDb()
    .selectFrom("password_accounts")
    .select(accountColumns)
    .where(column, "=", identifier)
    .executeTakeFirst();
  return row ? toAccount(row) : null;
};

export const findUserPasswordAccount = async (userId: string) => {
  const row = await getAuthDb()
    .selectFrom("password_accounts")
    .select(accountColumns)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return row ? toAccount(row) : null;
};

// True while no password change came after the one the account was read at.
const isGeneration = (userId: string, generation: number) => {
  const account = getAuthDb()
    .selectFrom("password_accounts")
    .select("user_id")
    .where("user_id", "=", userId)
    .where("generation", "=", generation);
  return sql<boolean>`exists ${account}`;
};

// The `Set-Cookie` value, or null when the password changed meanwhile.
export const signInWithPassword = async (
  request: Request,
  { userId, passwordHash, generation }: PasswordAccount,
  newHash: string | null,
) => {
  const earlierQueries: CompiledQuery[] = [];
  if (newHash !== null) {
    const rehash = getAuthDb()
      .updateTable("password_accounts")
      .set({ password_hash: newHash, updated_at: new Date().toISOString() })
      .where("user_id", "=", userId)
      .where("password_hash", "=", passwordHash)
      .where("generation", "=", generation);
    earlierQueries.push(rehash.compile());
  }

  const condition = isGeneration(userId, generation);
  return startSessionIf(request, userId, condition, earlierQueries);
};

// Ends every session of the user, then starts one.
// The `Set-Cookie` value, or null when the password changed meanwhile.
export const changePassword = async (
  request: Request,
  account: PasswordAccount,
  newHash: string,
) => {
  const { userId, generation } = account;
  const db = getAuthDb();
  const update = db
    .updateTable("password_accounts")
    .set({
      password_hash: newHash,
      generation: getNextGeneration(account),
      updated_at: new Date().toISOString(),
    })
    .where("user_id", "=", userId)
    .where("generation", "=", generation);
  // Needs a freshly salted `newHash`: it tells this change from a racing one.
  const changedAccount = db
    .selectFrom("password_accounts")
    .select("user_id")
    .where("user_id", "=", userId)
    .where("password_hash", "=", newHash);
  const isChanged = sql<boolean>`exists ${changedAccount}`;
  const endSessions = db
    .deleteFrom("sessions")
    .where("user_id", "=", userId)
    .where(isChanged);
  const earlierQueries = [update.compile(), endSessions.compile()];
  return startSessionIf(request, userId, isChanged, earlierQueries);
};
