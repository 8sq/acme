import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../db/migrate.server.ts";
import { createAuth, createPasswordAccounts } from "./migrations.server.ts";
import {
  changePassword,
  createPasswordAccount,
  findPasswordAccount,
  findUserPasswordAccount,
  signInWithPassword,
} from "./password-accounts.server.ts";
import { findSession, signIn } from "./sessions.server.ts";
import { findOrCreateUser, getAuthDb } from "./users.server.ts";

// Runs after the real batch: may change the database, or throw as a lost reply.
let afterBatch: (() => Promise<void>) | null = null;

vi.mock(import("../db/index.server.ts"), async (importOriginal) => {
  const original = await importOriginal();
  const wrapped: typeof original.batch = async (db, queries) => {
    const results = await original.batch(db, queries);
    const hook = afterBatch;
    afterBatch = null;
    await hook?.();
    return results;
  };
  return { ...original, batch: wrapped };
});

const migrations = {
  default: {
    "00_0001_create_auth": createAuth,
    "00_0002_create_password_accounts": createPasswordAccounts,
  },
};

const migrateTo = (target: string) => {
  return migrate(migrations, [target, "--db", "default"]);
};

const resetTables = async () => {
  // On D1, a step that failed in an earlier test would block this one.
  await getAuthDb().schema.dropTable("migration_lock").ifExists().execute();
  await migrateTo("none");
  await migrateTo("00");
};

// A request carrying what a `Set-Cookie` value stored in the browser.
const createRequest = (setCookie?: string | null) => {
  const [cookie = ""] = (setCookie ?? "").split(";");
  return new Request("http://localhost/", { headers: { Cookie: cookie } });
};

const createAda = async () => {
  const created = await createPasswordAccount("ada", "ada@example.com", "h1");
  if (created.userId === null) throw new Error("ada is taken");
  return created.userId;
};

const findAda = async () => {
  const account = await findPasswordAccount("ada");
  if (!account) throw new Error("ada is missing");
  return account;
};

const countSessions = async (userId: string) => {
  const rows = await getAuthDb()
    .selectFrom("sessions")
    .select("id")
    .where("user_id", "=", userId)
    .execute();
  return rows.length;
};

const getHash = async (userId: string) => {
  return (await findUserPasswordAccount(userId))?.passwordHash;
};

describe("the password accounts migration", () => {
  it("deletes the test login's users, keeping the others", async () => {
    await getAuthDb().schema.dropTable("migration_lock").ifExists().execute();
    await migrateTo("none");
    await migrate({ default: { "00_0001_create_auth": createAuth } }, [
      "00",
      "--db",
      "default",
    ]);
    const tester = await findOrCreateUser({
      provider: "test",
      subject: "Yugi",
    });
    const google = await findOrCreateUser({ provider: "google", subject: "1" });
    await signIn(createRequest(), tester.id);
    await migrateTo("00");
    const users = await getAuthDb().selectFrom("users").select("id").execute();

    expect(users).toEqual([{ id: google.id }]);
    expect(await countSessions(tester.id)).toBe(0);
  });

  it("runs down, deleting password users only, then up again", async () => {
    await resetTables();
    const userId = await createAda();
    await signIn(createRequest(), userId);
    const google = await findOrCreateUser({ provider: "google", subject: "1" });
    await migrateTo("00_0001");
    const users = await getAuthDb().selectFrom("users").select("id").execute();

    expect(users).toEqual([{ id: google.id }]);
    expect(await countSessions(userId)).toBe(0);
    await expect(findPasswordAccount("ada")).rejects.toThrow();

    await migrateTo("00");
    expect(await findPasswordAccount("ada")).toBeNull();
  });

  it.each([
    { username: "a@b", email: "a@b.c" },
    { username: "Ada", email: "a@b.c" },
    { username: "ada", email: "ab.c" },
    { username: "ada", email: "@b.c" },
    { username: "ada", email: "A@b.c" },
  ])("refuses $username and $email", async ({ username, email }) => {
    await resetTables();
    const insert = sql`insert into password_accounts
      (user_id, username, email, password_hash, generation, updated_at)
      values ('x', ${username}, ${email}, 'h', 1, '')`;

    await expect(insert.execute(getAuthDb())).rejects.toThrow(/check/iu);
  });
});

describe("createPasswordAccount", () => {
  beforeEach(resetTables);

  afterEach(() => {
    afterBatch = null;
  });

  it("succeeds when its batch committed but the reply was lost", async () => {
    afterBatch = () => Promise.reject(new Error("network lost"));
    const created = await createPasswordAccount("ada", "a@b.c", "h1");
    const account = await findPasswordAccount("ada");

    expect(created).toEqual({ userId: account?.userId, taken: [] });
  });

  it("rethrows a batch error when nothing is taken", async () => {
    afterBatch = async () => {
      await getAuthDb().deleteFrom("users").execute();
      throw new Error("network lost");
    };

    await expect(createPasswordAccount("ada", "a@b.c", "h1")).rejects.toThrow(
      "creating a password account failed",
    );
  });

  it("tries again when the account in the way is deleted meanwhile", async () => {
    const racerId = await createAda();
    afterBatch = async () => {
      await getAuthDb().deleteFrom("users").where("id", "=", racerId).execute();
    };
    const created = await createPasswordAccount("ada", "ada@example.com", "h2");

    expect(created.userId).not.toBeNull();
    expect(await findPasswordAccount("ada")).toMatchObject({
      userId: created.userId,
      passwordHash: "h2",
    });
  });

  it("makes a user named by the username, with a password login", async () => {
    const userId = await createAda();
    const db = getAuthDb();
    const user = await db.selectFrom("users").selectAll().executeTakeFirst();
    const logins = await db.selectFrom("logins").selectAll().execute();
    const account = await db
      .selectFrom("password_accounts")
      .selectAll()
      .executeTakeFirst();

    expect(user).toMatchObject({ id: userId, name: "ada", email: null });
    expect(logins).toEqual([
      { provider: "password", subject: userId, user_id: userId },
    ]);
    expect(account).toMatchObject({
      username: "ada",
      email: "ada@example.com",
      email_verified_at: null,
      password_hash: "h1",
      generation: 1,
    });
  });

  it.each([
    { username: "ada", email: "other@example.com", taken: ["username"] },
    { username: "other", email: "ada@example.com", taken: ["email"] },
    { username: "ada", email: "ada@example.com", taken: ["username", "email"] },
  ])("refuses $taken already taken", async ({ username, email, taken }) => {
    await createAda();
    const created = await createPasswordAccount(username, email, "h2");
    const users = await getAuthDb().selectFrom("users").select("id").execute();

    expect(created).toEqual({ userId: null, taken });
    expect(users).toHaveLength(1);
  });

  it("creates one account from racing sign-ups", async () => {
    const racing = Array.from({ length: 8 }, (_entry, index) => {
      return createPasswordAccount("ada", `ada${index}@example.com`, "h");
    });
    const results = await Promise.all(racing);
    const created = results.filter(({ userId }) => userId !== null);
    const users = await getAuthDb().selectFrom("users").select("id").execute();

    expect(created).toHaveLength(1);
    expect(users).toHaveLength(1);
  });

  it("goes with its user", async () => {
    const userId = await createAda();
    await getAuthDb().deleteFrom("users").where("id", "=", userId).execute();

    expect(await findPasswordAccount("ada")).toBeNull();
  });
});

describe("findPasswordAccount", () => {
  beforeEach(resetTables);

  it.each(["ada", "ada@example.com"])("finds the account by %s", async (id) => {
    const userId = await createAda();
    expect(await findPasswordAccount(id)).toEqual({
      userId,
      username: "ada",
      email: "ada@example.com",
      passwordHash: "h1",
      generation: 1,
    });
  });

  it.each(["bob", "bob@example.com", "ada@example", "ADA"])(
    "finds nothing for %s",
    async (id) => {
      await createAda();
      expect(await findPasswordAccount(id)).toBeNull();
    },
  );

  it("finds no account for a user who signs in elsewhere", async () => {
    const user = await findOrCreateUser({ provider: "google", subject: "1" });
    expect(await findUserPasswordAccount(user.id)).toBeNull();
  });
});

describe("signInWithPassword", () => {
  beforeEach(resetTables);

  it("starts a session, ending the previous one", async () => {
    const userId = await createAda();
    const previous = createRequest(await signIn(createRequest(), userId));
    const cookie = await signInWithPassword(previous, await findAda(), null);

    expect(await findSession(createRequest(cookie))).not.toBeNull();
    expect(await findSession(previous)).toBeNull();
  });

  it("stores a rehash, keeping the generation", async () => {
    const userId = await createAda();
    await signInWithPassword(createRequest(), await findAda(), "h2");

    expect(await findUserPasswordAccount(userId)).toEqual({
      userId,
      username: "ada",
      email: "ada@example.com",
      passwordHash: "h2",
      generation: 1,
    });
  });

  it("signs in both of two racing rehashes, storing one", async () => {
    const userId = await createAda();
    const account = await findAda();
    const cookies = await Promise.all([
      signInWithPassword(createRequest(), account, "h2"),
      signInWithPassword(createRequest(), account, "h3"),
    ]);

    expect(cookies.every((cookie) => cookie !== null)).toBe(true);
    expect(["h2", "h3"]).toContain(await getHash(userId));
  });

  it("leaves only the change's session when sign-ins race a change", async () => {
    const userId = await createAda();
    const verified = await findAda();
    const signIns = Array.from({ length: 4 }, () => {
      return signInWithPassword(createRequest(), verified, null);
    });
    const [changed, ...signedIn] = await Promise.all([
      changePassword(createRequest(), verified, "h2"),
      ...signIns,
    ]);
    const live = await Promise.all(
      signedIn.map((cookie) => findSession(createRequest(cookie))),
    );

    expect(await findSession(createRequest(changed))).not.toBeNull();
    expect(live.every((session) => session === null)).toBe(true);
    expect(await countSessions(userId)).toBe(1);
  });

  it("starts nothing after a password change, keeping the session", async () => {
    const userId = await createAda();
    const verified = await findAda();
    const previous = createRequest(await signIn(createRequest(), userId));
    await changePassword(createRequest(), verified, "h2");
    const changedSessions = await countSessions(userId);
    const cookie = await signInWithPassword(previous, verified, "h3");

    expect(cookie).toBeNull();
    expect(await getHash(userId)).toBe("h2");
    expect(await countSessions(userId)).toBe(changedSessions);
  });
});

describe("changePassword", () => {
  beforeEach(resetTables);

  it("ends every session, starting a new one", async () => {
    const userId = await createAda();
    const current = createRequest(await signIn(createRequest(), userId));
    const other = createRequest(await signIn(createRequest(), userId));
    const cookie = await changePassword(current, await findAda(), "h2");

    expect(await findSession(createRequest(cookie))).not.toBeNull();
    expect(await findSession(current)).toBeNull();
    expect(await findSession(other)).toBeNull();
    expect(await countSessions(userId)).toBe(1);
    expect(await findUserPasswordAccount(userId)).toEqual({
      userId,
      username: "ada",
      email: "ada@example.com",
      passwordHash: "h2",
      generation: 2,
    });
  });

  it("keeps a rehash's password changeable", async () => {
    const userId = await createAda();
    const verified = await findAda();
    await signInWithPassword(createRequest(), verified, "h1-rehashed");

    expect(
      await changePassword(createRequest(), verified, "h2"),
    ).not.toBeNull();
    expect(await getHash(userId)).toBe("h2");
  });

  it("lets only the first of two racing changes through", async () => {
    const userId = await createAda();
    const current = createRequest(await signIn(createRequest(), userId));
    const verified = await findAda();
    const cookies = await Promise.all([
      changePassword(current, verified, "h2"),
      changePassword(current, verified, "h3"),
    ]);
    const winner = cookies.findIndex((cookie) => cookie !== null);

    expect(cookies.filter((cookie) => cookie === null)).toHaveLength(1);
    expect(await getHash(userId)).toBe(winner === 0 ? "h2" : "h3");
    expect(await countSessions(userId)).toBe(1);
    expect(await findUserPasswordAccount(userId)).toMatchObject({
      generation: 2,
    });
  });

  it("changes nothing after another change", async () => {
    const userId = await createAda();
    const stale = await findAda();
    await changePassword(createRequest(), stale, "h2");
    const session = createRequest(await signIn(createRequest(), userId));

    expect(await changePassword(session, stale, "h3")).toBeNull();
    expect(await getHash(userId)).toBe("h2");
    expect(await findSession(session)).not.toBeNull();
  });
});
