import { createContext, type RouterContextProvider } from "react-router";
import { findSession, type Session } from "./sessions.server.ts";
import type { User } from "./users.server.ts";

export interface SessionLookup {
  request: Request;
  session?: Promise<Session | null>;
  isClosed: boolean;
}

export const lookupContext = createContext<SessionLookup | null>(null);

const getLookup = (
  context: Readonly<RouterContextProvider>,
  caller: string,
) => {
  const lookup = context.get(lookupContext);
  if (lookup === null) {
    throw new Error(`${caller} needs authMiddleware on the root route`);
  }

  return lookup;
};

// authMiddleware's cross-site check keeps other sites from posting to routes.
export const checkAuthMiddleware = (
  context: Readonly<RouterContextProvider>,
  route: string,
) => {
  getLookup(context, route);
};

export const getRequest = (
  context: Readonly<RouterContextProvider>,
  caller: string,
) => {
  return getLookup(context, caller).request;
};

const startLookup = (context: Readonly<RouterContextProvider>) => {
  const lookup = getLookup(context, "getUser()");
  if (lookup.session === undefined && lookup.isClosed) {
    const message =
      "the first getUser() came after the loaders and actions returned";
    throw new Error(message);
  }

  const session = lookup.session ?? findSession(lookup.request);
  lookup.session = session;
  return { session };
};

// False when the lookup failed, which it logs: answer 503, never guess.
export const lookUpSession = async (
  context: Readonly<RouterContextProvider>,
) => {
  // Outside the `try`: startLookup only throws for a mistake in the caller.
  const { session } = startLookup(context);
  try {
    return await session;
  } catch (error) {
    console.error("the session lookup failed", error);
    return false;
  }
};

/**
 * The signed-in user, or null. Queries once per request, on the first call.
 *
 * Make that call before the loader or action returns, never in a promise it
 * leaves pending: the response headers depend on it.
 */
export const getUser = async (
  context: Readonly<RouterContextProvider>,
): Promise<User | null> => {
  const session = await startLookup(context).session;
  return session?.user ?? null;
};
