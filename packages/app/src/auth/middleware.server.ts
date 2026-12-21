import {
  createContext,
  type MiddlewareFunction,
  type RouterContextProvider,
} from "react-router";
import { runtime } from "#runtime";
import {
  findSession,
  renewSession,
  type Session,
  setsSessionCookie,
} from "./sessions.server.ts";
import { getSilentRedirect } from "./silent.server.ts";
import type { User } from "./users.server.ts";

interface SessionLookup {
  request: Request;
  session?: Promise<Session | null>;
  isClosed: boolean;
}

const lookupContext = createContext<SessionLookup | null>(null);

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

/**
 * The signed-in user, or null. Queries once per request, on the first call.
 *
 * Make that call before the loader or action returns, never in a promise it
 * leaves pending: the response headers depend on it.
 */
export const getUser = async (
  context: Readonly<RouterContextProvider>,
): Promise<User | null> => {
  const lookup = getLookup(context, "getUser()");
  if (lookup.session === undefined && lookup.isClosed) {
    const message =
      "the first getUser() came after the loaders and actions returned";
    throw new Error(message);
  }

  lookup.session ??= findSession(lookup.request);
  const session = await lookup.session;
  return session?.user ?? null;
};

// Some CDNs obey these over Cache-Control.
const cdnCacheHeaders = [
  "CDN-Cache-Control",
  "Cloudflare-CDN-Cache-Control",
  "Surrogate-Control",
];

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

// React Router's own check skips resource routes.
const isCrossSite = ({ method, headers }: Request) => {
  // A WebSocket handshake is a GET that any site can open with our cookies.
  if (safeMethods.has(method) && !headers.has("Upgrade")) return false;

  const site = headers.get("Sec-Fetch-Site");
  if (site !== null) return site !== "same-origin" && site !== "none";

  // Browsers leave Sec-Fetch-Site out on plain http.
  const origin = headers.get("Origin");
  if (origin === null) return false;

  // The scheme counts: a network attacker can serve our host over http.
  const { publicOrigin } = runtime;
  if (publicOrigin !== null) return origin !== publicOrigin;

  // Hosts alone: behind a TLS proxy, the server sees http, the browser https.
  return URL.parse(origin)?.host !== headers.get("Host");
};

// A failed lookup has already reached whoever called getUser().
const renew = async ({ request, session }: SessionLookup) => {
  const found = await session?.catch(() => null);
  if (!found) return null;

  try {
    return await renewSession(request, found);
  } catch (error) {
    console.error("renewing a session failed", error);
    return null;
  }
};

/**
 * Lets loaders and actions call `getUser()`, and refuses cross-site posts.
 *
 * Put it first in the root route's `middleware`.
 */
export const authMiddleware: MiddlewareFunction<Response> = async (
  { request, context },
  next,
) => {
  if (isCrossSite(request)) {
    return new Response("Cross-site request refused", { status: 403 });
  }

  const lookup: SessionLookup = { request, isClosed: false };
  context.set(lookupContext, lookup);
  const silentRedirect = await getSilentRedirect(request);
  if (silentRedirect) return silentRedirect;

  // Rejects when a later middleware throws an error on a resource route.
  const response = await next().finally(() => {
    lookup.isClosed = true;
  });

  const setsCookie = setsSessionCookie(response.headers);
  if (lookup.session === undefined && !setsCookie) return response;

  // A sign-in or sign-out cookie wins over a renewal.
  const renewedCookie = setsCookie ? null : await renew(lookup);
  // A copy: Response.redirect() has immutable headers.
  const privateResponse = new Response(response.body, response);
  privateResponse.headers.set("Cache-Control", "private, no-store");
  for (const name of cdnCacheHeaders) privateResponse.headers.delete(name);
  if (renewedCookie !== null) {
    privateResponse.headers.append("Set-Cookie", renewedCookie);
  }
  return privateResponse;
};
