/// <reference path="./globals.d.ts" />
import { parseTrustedProxies, resolveClientAddress } from "./client-address.ts";
import { createMemoryStore } from "./rate-limit-store.ts";

// The dev server has no proxy in front, so a leftover setting must not apply.
const trustedProxies = parseTrustedProxies(
  __ACME_DEV_SERVER__ ? "" : process.env.TRUSTED_PROXIES,
);
// About 12 MB of keys. A full store refuses new keys until a window ends.
const store = createMemoryStore({ maxEntries: 100_000 });

/**
 * The app name, first in each key, so apps sharing a store never mix keys.
 */
export const getRateLimitScope = () => {
  return __ACME_NAME__;
};

export const hitRateLimit = (
  _binding: string,
  key: string,
  limit: number,
  periodSeconds: number,
) => {
  return store.hit(key, limit, periodSeconds);
};

// Every budget shares the store, which needs no binding.
export const checkRateLimits = (_bindings: readonly string[]) => undefined;

/**
 * Null without the socket's address, which the server entry passes.
 */
export const getClientAddress = (request: Request, peer?: string) => {
  if (peer === undefined) return null;

  const forwardedFor = request.headers.get("X-Forwarded-For");
  return resolveClientAddress(peer, forwardedFor, trustedProxies);
};
