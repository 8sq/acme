import { batch } from "../db/index.server.ts";
import { getAuthDb, type User } from "./users.server.ts";

const sessionSeconds = 30 * 24 * 60 * 60;
// Bounds the work of one sign-in; the next ones delete the rest.
const maxExpiredDeletes = 100;

// The dev server only: phones on the LAN and Safari refuse `Secure` on http.
const getCookieName = () => {
  return import.meta.env.DEV ? "session" : "__Host-session";
};

const serializeCookie = (value: string, maxAge: number) => {
  const attributes = `Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax`;
  const cookie = `${getCookieName()}=${value}; ${attributes}`;
  return import.meta.env.DEV ? cookie : `${cookie}; Secure`;
};

const createToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const base64 = btoa(String.fromCodePoint(...bytes));
  return base64.replaceAll("+", "-").replaceAll("/", "_").replace("=", "");
};

// Null unless the request carries exactly one well-formed token.
const readToken = (request: Request) => {
  const prefix = `${getCookieName()}=`;
  const cookies = (request.headers.get("Cookie") ?? "").split(";");
  const values = cookies
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie.startsWith(prefix))
    .map((cookie) => cookie.slice(prefix.length));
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
    .selectFrom("acme_session")
    .innerJoin("acme_user", "acme_user.id", "acme_session.user_id")
    .select(["acme_user.id", "name", "email", "expires_at"])
    .where("acme_session.id", "=", id)
    .where("expires_at", ">", new Date().toISOString())
    .executeTakeFirst();
  if (!row) return null;

  const { expires_at: expiresAt, ...user } = row;
  return { id, expiresAt, user };
};

// Outside the sign-in's batch: on Postgres, concurrent sign-ins deleting the
// same rows would run out of retries and fail.
const deleteExpiredSessions = async (now: Date) => {
  const db = getAuthDb();
  const expired = db
    .selectFrom("acme_session")
    .select("id")
    .where("expires_at", "<=", now.toISOString())
    .orderBy("expires_at")
    .orderBy("id")
    .limit(maxExpiredDeletes);
  try {
    await db.deleteFrom("acme_session").where("id", "in", expired).execute();
  } catch (error) {
    console.error("deleting expired sessions failed", error);
  }
};

/**
 * Starts a session, ending the one the request carried.
 *
 * @returns The `Set-Cookie` value.
 */
export const signIn = async (request: Request, userId: string) => {
  const db = getAuthDb();
  const token = createToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + sessionSeconds * 1000);
  const insertSession = db
    .insertInto("acme_session")
    .values({
      id: await hashToken(token),
      user_id: userId,
      created_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
    })
    .compile();
  // Matches no row when the request carries no token.
  const deletePrevious = db
    .deleteFrom("acme_session")
    .where("id", "=", (await readSessionId(request)) ?? "")
    .compile();
  await batch(db, [insertSession, deletePrevious]);
  await deleteExpiredSessions(now);
  return serializeCookie(token, sessionSeconds);
};

/**
 * Ends the session the request carries, if any.
 *
 * @returns The `Set-Cookie` value that clears the cookie.
 */
export const signOut = async (request: Request) => {
  const id = await readSessionId(request);
  if (id !== null) {
    await getAuthDb().deleteFrom("acme_session").where("id", "=", id).execute();
  }

  return serializeCookie("", 0);
};
