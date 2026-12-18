import { type CompiledQuery, type Expression, type SqlBool, sql } from "kysely";
import { batch } from "../db/index.server.ts";
import { asText, getAuthDb, type User } from "./users.server.ts";

const daySeconds = 24 * 60 * 60;
const sessionSeconds = 30 * daySeconds;
// Bounds the work of one sign-in; the next ones delete the rest.
const maxExpiredDeletes = 100;

// The dev server only: phones on the LAN and Safari refuse `Secure` on http.
const getCookieName = (name: string) => {
  return __ACME_DEV_SERVER__ ? name : `__Host-${name}`;
};

export const serializeCookie = (
  name: string,
  value: string,
  maxAge: number,
) => {
  const attributes = `Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax`;
  const cookie = `${getCookieName(name)}=${value}; ${attributes}`;
  return __ACME_DEV_SERVER__ ? cookie : `${cookie}; Secure`;
};

export const readCookieValues = (request: Request, name: string) => {
  const prefix = `${getCookieName(name)}=`;
  const cookies = (request.headers.get("Cookie") ?? "").split(";");
  return cookies
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie.startsWith(prefix))
    .map((cookie) => cookie.slice(prefix.length));
};

export const countCookies = (request: Request, namePrefix: string) => {
  const prefix = getCookieName(namePrefix);
  const cookies = (request.headers.get("Cookie") ?? "").split(";");
  return cookies.filter((cookie) => cookie.trim().startsWith(prefix)).length;
};

export const setsSessionCookie = (headers: Headers) => {
  const prefix = `${getCookieName("session")}=`;
  return headers.getSetCookie().some((cookie) => cookie.startsWith(prefix));
};

const getExpiry = (now: Date) => {
  return new Date(now.getTime() + sessionSeconds * 1000).toISOString();
};

export const createToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const base64 = btoa(String.fromCodePoint(...bytes));
  return base64.replaceAll("+", "-").replaceAll("/", "_").replace("=", "");
};

// Null unless the request carries exactly one well-formed token.
const readToken = (request: Request) => {
  const values = readCookieValues(request, "session");
  const [token] = values;
  if (token === undefined || values.length > 1) return null;

  return /^[\w-]{43}$/u.test(token) ? token : null;
};

const hashToken = async (token: string) => {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hexBytes = Array.from(new Uint8Array(digest), (byte) => {
    return byte.toString(16).padStart(2, "0");
  });
  return hexBytes.join("");
};

const readSessionId = async (request: Request) => {
  const token = readToken(request);
  return token === null ? null : hashToken(token);
};

export interface Session {
  id: string;
  expiresAt: string;
  user: User;
}

// Null for a missing, malformed, unknown or expired token alike.
export const findSession = async (
  request: Request,
): Promise<Session | null> => {
  const id = await readSessionId(request);
  if (id === null) return null;

  const row = await getAuthDb()
    .selectFrom("sessions")
    .innerJoin("users", "users.id", "sessions.user_id")
    .select(["users.id", "name", "email", "expires_at"])
    .where("sessions.id", "=", id)
    .where("expires_at", ">", new Date().toISOString())
    .executeTakeFirst();
  if (!row) return null;

  const { expires_at: expiresAt, ...user } = row;
  return { id, expiresAt, user };
};

// Renews once a day at most. Returns the `Set-Cookie` value, or null.
export const renewSession = async (
  request: Request,
  { id, expiresAt }: Session,
) => {
  const now = new Date();
  const secondsLeft = (Date.parse(expiresAt) - now.getTime()) / 1000;
  const token = readToken(request);
  if (token === null || secondsLeft >= sessionSeconds - daySeconds) return null;

  // Never brings back a session that was signed out or expired meanwhile.
  const { numUpdatedRows } = await getAuthDb()
    .updateTable("sessions")
    .set({ expires_at: getExpiry(now) })
    .where("id", "=", id)
    .where("expires_at", ">", now.toISOString())
    .executeTakeFirstOrThrow();
  return numUpdatedRows === 0n
    ? null
    : serializeCookie("session", token, sessionSeconds);
};

// Outside the sign-in's batch: on Postgres, concurrent sign-ins deleting the
// same rows would run out of retries and fail.
const deleteExpiredSessions = async (now: Date) => {
  const db = getAuthDb();
  const expired = db
    .selectFrom("sessions")
    .select("id")
    .where("expires_at", "<=", now.toISOString())
    .orderBy("expires_at")
    .orderBy("id")
    .limit(maxExpiredDeletes);
  try {
    // Checked again: a session may be renewed after the subquery reads it.
    await db
      .deleteFrom("sessions")
      .where("id", "in", expired)
      .where("expires_at", "<=", now.toISOString())
      .execute();
  } catch (error) {
    console.error("deleting expired sessions failed", error);
  }
};

// `earlierQueries` run first in the batch, and may make `condition` false.
export const startSessionIf = async (
  request: Request,
  userId: string,
  condition: Expression<SqlBool>,
  earlierQueries: readonly CompiledQuery[] = [],
) => {
  const db = getAuthDb();
  const token = createToken();
  const now = new Date();
  const values = [
    asText(await hashToken(token)),
    asText(userId),
    asText(now.toISOString()),
    asText(getExpiry(now)),
  ];
  const insertSession = sql<{ id: string }>`
    insert into sessions (id, user_id, created_at, expires_at)
    select ${sql.join(values)} where ${condition} returning id`;
  // Matches no row when the request carries no token.
  const deletePrevious = db
    .deleteFrom("sessions")
    .where("id", "=", (await readSessionId(request)) ?? "")
    .where(condition)
    .compile();
  const queries = [
    ...earlierQueries,
    insertSession.compile(db),
    deletePrevious,
  ];
  const results = await batch(db, queries);
  await deleteExpiredSessions(now);
  const isStarted = (results.at(-2)?.rows.length ?? 0) > 0;
  return isStarted ? serializeCookie("session", token, sessionSeconds) : null;
};

/**
 * Starts a session, ending the one the request carried.
 *
 * Redirect afterwards: `getUser()` may keep its answer for this request.
 *
 * @returns The `Set-Cookie` value.
 */
export const signIn = async (request: Request, userId: string) => {
  const cookie = await startSessionIf(request, userId, sql<boolean>`1 = 1`);
  if (cookie === null) throw new Error("the session was not started");

  return cookie;
};

/**
 * Ends the session the request carries, if any.
 *
 * Redirect afterwards: `getUser()` may keep its answer for this request.
 *
 * @returns The `Set-Cookie` value that clears the cookie.
 */
export const signOut = async (request: Request) => {
  const id = await readSessionId(request);
  if (id !== null) {
    await getAuthDb().deleteFrom("sessions").where("id", "=", id).execute();
  }

  return serializeCookie("session", "", 0);
};
