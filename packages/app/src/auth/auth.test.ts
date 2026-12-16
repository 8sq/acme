import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "#runtime/db";
import { migrate } from "../db/migrate.server.ts";
import { findOrCreateUser, signIn, signOut } from "./index.server.ts";
import { createAuth } from "./migrations.server.ts";
import { findSession } from "./sessions.server.ts";
import { getAuthDb } from "./users.server.ts";

const migrateTo = (target: string) => {
  const migrations = { default: { "00_0001_create_auth": createAuth } };
  return migrate(migrations, [target, "--db", "default"]);
};

const resetTables = async () => {
  const { schema } = getAuthDb();
  await schema.dropTable("session_hold").ifExists().execute();
  // On D1, a step that failed in an earlier test would block this one.
  await schema.dropTable("migration_lock").ifExists().execute();
  await migrateTo("none");
  await migrateTo("00");
};

const ada = { provider: "google", subject: "1", name: "Ada", email: "a@b.c" };

const countRows = async () => {
  const db = getAuthDb();
  const users = await db.selectFrom("users").select("id").execute();
  const logins = await db.selectFrom("logins").select("user_id").execute();
  return { users: users.length, logins: logins.length };
};

const getSessionIds = async () => {
  const query = getAuthDb().selectFrom("sessions").select("id");
  const rows = await query.orderBy("id").execute();
  return rows.map(({ id }) => id);
};

const insertSession = async (id: string, userId: string, expiresAt: Date) => {
  await getAuthDb()
    .insertInto("sessions")
    .values({
      id,
      user_id: userId,
      created_at: new Date(0).toISOString(),
      expires_at: expiresAt.toISOString(),
    })
    .execute();
};

// A request carrying what a `Set-Cookie` value stored in the browser.
const createRequest = (setCookie?: string) => {
  const [cookie = ""] = (setCookie ?? "").split(";");
  return new Request("http://localhost/", { headers: { Cookie: cookie } });
};

const hashHex = async (text: string) => {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new DataView(digest);
  const words = Array.from({ length: 8 }, (_entry, index) => {
    return view
      .getUint32(index * 4)
      .toString(16)
      .padStart(8, "0");
  });
  return words.join("");
};

describe("the auth migration", () => {
  it("runs up, down, then up again", async () => {
    await resetTables();
    await findOrCreateUser(ada);
    await migrateTo("none");
    await expect(countRows()).rejects.toThrow();

    await migrateTo("00");
    expect(await countRows()).toEqual({ users: 0, logins: 0 });
  });

  it("creates no table when the app already has one of them", async () => {
    await resetTables();
    await migrateTo("none");
    const db = getDb("default");
    await sql`create table sessions (id text)`.execute(db);
    const running = migrateTo("00");
    await expect(running).rejects.toThrow("failed at 00_0001_create_auth");
    const tables = await db.introspection.getTables();
    await sql`drop table sessions`.execute(db);

    expect(tables.map(({ name }) => name)).not.toContain("users");
  });

  it("refuses an expiry in another format", async () => {
    await resetTables();
    const { id } = await findOrCreateUser(ada);
    const insert = sql`insert into sessions (id, user_id, created_at, expires_at)
      values ('a', ${id}, '', '2026-12-15 00:00:00')`;

    await expect(insert.execute(getDb("default"))).rejects.toThrow(/check/iu);
  });

  it("deletes a user's logins and sessions with the user", async () => {
    await resetTables();
    const { id } = await findOrCreateUser(ada);
    await signIn(createRequest(), id);
    await getAuthDb().deleteFrom("users").where("id", "=", id).execute();

    expect(await countRows()).toEqual({ users: 0, logins: 0 });
    expect(await getSessionIds()).toEqual([]);
  });
});

describe("findOrCreateUser", () => {
  beforeEach(resetTables);

  it("creates one user from racing first logins", async () => {
    const racing = Array.from({ length: 8 }, () => findOrCreateUser(ada));
    const users = await Promise.all(racing);

    expect(new Set(users.map(({ id }) => id)).size).toBe(1);
    expect(await countRows()).toEqual({ users: 1, logins: 1 });
  });

  it("keeps the user when their email changes", async () => {
    const { id } = await findOrCreateUser(ada);
    const user = await findOrCreateUser({ ...ada, email: "new@b.c" });

    expect(user).toEqual({ id, name: "Ada", email: "new@b.c" });
    expect(await countRows()).toEqual({ users: 1, logins: 1 });
  });

  it.each([
    { change: "subject", login: { ...ada, subject: "2" } },
    { change: "provider", login: { ...ada, provider: "test" } },
  ])("makes another user for another $change", async ({ login }) => {
    const first = await findOrCreateUser(ada);
    const second = await findOrCreateUser(login);

    expect(second.id).not.toBe(first.id);
    expect(second.email).toBe(first.email);
  });

  it("keeps an omitted name and email", async () => {
    const user = await findOrCreateUser(ada);
    const { provider, subject } = ada;

    expect(await findOrCreateUser({ provider, subject })).toEqual(user);
  });

  it.each([{ provider: "" }, { subject: "" }])(
    "refuses a login with %o",
    async (empty) => {
      const finding = findOrCreateUser({ ...ada, ...empty });

      await expect(finding).rejects.toThrow("needs a provider and a subject");
      expect(await countRows()).toEqual({ users: 0, logins: 0 });
    },
  );

  it("leaves a name and email never given empty", async () => {
    const user = await findOrCreateUser({ provider: "google", subject: "1" });
    expect(user).toMatchObject({ name: null, email: null });
  });
});

describe("sessions", () => {
  beforeEach(resetTables);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("finds the user signed in, storing only a hash of the token", async () => {
    const user = await findOrCreateUser(ada);
    const request = createRequest(await signIn(createRequest(), user.id));
    const session = await findSession(request);
    const [, token = ""] = request.headers.get("Cookie")?.split("=") ?? [];

    expect(session?.user).toEqual(user);
    expect(token).toMatch(/^[\w-]{43}$/u);
    expect(await getSessionIds()).toEqual([await hashHex(token)]);
  });

  it("uses a __Host- cookie outside the dev server", async () => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    const { id } = await findOrCreateUser(ada);
    const cookie = await signIn(createRequest(), id);

    expect(cookie).toMatch(
      /^__Host-session=[\w-]{43}; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Lax; Secure$/u,
    );
    expect(await findSession(createRequest(cookie))).not.toBeNull();
    expect(await signOut(createRequest(cookie))).toBe(
      "__Host-session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; Secure",
    );
  });

  it("finds no user 30 days after the sign-in", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01") });
    const { id } = await findOrCreateUser(ada);
    const request = createRequest(await signIn(createRequest(), id));
    vi.setSystemTime(new Date("2026-01-30T23:59:59.999Z"));
    expect(await findSession(request)).not.toBeNull();

    vi.setSystemTime(new Date("2026-01-31"));
    expect(await findSession(request)).toBeNull();
    expect(await getSessionIds()).toHaveLength(1);
  });

  it("ends the session a sign-in replaces", async () => {
    const { id } = await findOrCreateUser(ada);
    const before = createRequest(await signIn(createRequest(), id));
    const after = createRequest(await signIn(before, id));

    expect(await findSession(before)).toBeNull();
    expect(await findSession(after)).not.toBeNull();
  });

  it("changes nothing when a sign-in fails", async () => {
    const { id } = await findOrCreateUser(ada);
    const request = createRequest(await signIn(createRequest(), id));
    await insertSession("expired", id, new Date(0));
    const ids = await getSessionIds();

    await expect(signIn(request, "unknown")).rejects.toThrow();
    expect(await getSessionIds()).toEqual(ids);
    expect(await findSession(request)).not.toBeNull();
  });

  it("deletes only expired sessions on a sign-in", async () => {
    const { id } = await findOrCreateUser(ada);
    await insertSession("expired", id, new Date(Date.now() - 1));
    await insertSession("live", id, new Date(Date.now() + 60_000));
    await signIn(createRequest(), id);
    const ids = await getSessionIds();

    expect(ids).toHaveLength(2);
    expect(ids).toContain("live");
  });

  it("deletes at most 100 expired sessions, oldest first", async () => {
    const { id } = await findOrCreateUser(ada);
    const expired = Array.from({ length: 101 }, (_entry, index) => {
      return insertSession(`expired-${index}`, id, new Date(index));
    });
    await Promise.all(expired);
    await signIn(createRequest(), id);
    const ids = await getSessionIds();

    expect(ids).toHaveLength(2);
    expect(ids).toContain("expired-100");
  });

  it("signs in even when deleting expired sessions fails", async () => {
    const logError = vi.spyOn(console, "error").mockReturnValue();
    const { id } = await findOrCreateUser(ada);
    await insertSession("expired", id, new Date(0));
    // A row referencing the expired session makes its delete fail.
    const db = getAuthDb();
    await sql`create table session_hold (id text references sessions (id))`.execute(
      db,
    );
    await sql`insert into session_hold values ('expired')`.execute(db);
    const request = createRequest(await signIn(createRequest(), id));

    expect(await findSession(request)).not.toBeNull();
    expect(await getSessionIds()).toContain("expired");
    expect(logError).toHaveBeenCalledOnce();
  });

  it("survives concurrent sign-ins deleting the same sessions", async () => {
    const { id } = await findOrCreateUser(ada);
    const expired = Array.from({ length: 150 }, (_entry, index) => {
      return insertSession(`expired-${index}`, id, new Date(index));
    });
    await Promise.all(expired);
    const signIns = Array.from({ length: 20 }, () => {
      return signIn(createRequest(), id);
    });
    await Promise.all(signIns);
    // Overlapping cleanups may all pick the same 100 rows.
    await signIn(createRequest(), id);

    expect(await getSessionIds()).toHaveLength(21);
  });

  it("signs out, with or without a session", async () => {
    const { id } = await findOrCreateUser(ada);
    const request = createRequest(await signIn(createRequest(), id));
    const cleared = "session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax";

    expect(await signOut(request)).toBe(cleared);
    expect(await getSessionIds()).toEqual([]);
    expect(await signOut(request)).toBe(cleared);
    expect(await signOut(createRequest())).toBe(cleared);
  });
});
