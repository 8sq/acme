import type { MiddlewareFunction } from "react-router";
import { runtime } from "#runtime";
import { checkDefaultLimit } from "../rate-limit/limiter.server.ts";
import { lookupContext, type SessionLookup } from "./lookup.server.ts";
import { renewSession, setsSessionCookie } from "./sessions.server.ts";
import { getSilentRedirect } from "./silent.server.ts";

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
 * Lets loaders and actions call `getUser()`, refuses cross-site posts and caps
 * posts with the `default` rate limit.
 *
 * Put it first in the root route's `middleware`.
 */
export const authMiddleware: MiddlewareFunction<Response> = async (
  { request, context, pattern },
  next,
) => {
  if (isCrossSite(request)) {
    return new Response("Cross-site request refused", { status: 403 });
  }

  const lookup: SessionLookup = { request, isClosed: false };
  context.set(lookupContext, lookup);
  // Request uppercases GET, HEAD and OPTIONS, so any spelling of them matches.
  if (!safeMethods.has(request.method)) {
    const refusal = await checkDefaultLimit(context, pattern);
    if (refusal) return refusal;
  }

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
