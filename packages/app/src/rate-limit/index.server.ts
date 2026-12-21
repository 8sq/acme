import type { MiddlewareFunction, RouterContextProvider } from "react-router";
import { checkLimit, checkRateLimitName } from "./limiter.server.ts";

/**
 * Budget names, filled with `declare module "@acme/app/rate-limit"`.
 */
// oxlint-disable-next-line no-empty-object-type
export interface RateLimits {}

type RateLimitName = Extract<keyof RateLimits, string>;

/**
 * Refuses a request over `name`'s budget with a 429, before the route runs.
 *
 * Throws on a name missing from `@acme/vite`'s `rateLimits`.
 */
export const rateLimit = (
  name: RateLimitName,
): MiddlewareFunction<Response> => {
  checkRateLimitName(name);
  return async ({ context }, next) => {
    return (await checkLimit(context, name)) ?? next();
  };
};

/**
 * Counts against `name`: null to go on, else the response to return.
 *
 * @param options `key` is counted instead of the address or user id.
 */
export const limit = (
  context: Readonly<RouterContextProvider>,
  name: RateLimitName,
  { key }: { key?: string } = {},
) => {
  return checkLimit(context, name, key);
};
