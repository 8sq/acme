import {
  checkSkippedRoutes,
  normalizeRoutePattern,
  type Tier,
} from "@acme/shared/rate-limits";
import type { RouterContextProvider, ServerBuild } from "react-router";
import {
  checkRateLimits,
  getClientAddress,
  getRateLimitScope,
  hitRateLimit,
} from "#runtime/rate-limit";
import { escapeHtml, renderPage } from "../auth/flow.server.ts";
import { getRequest, getUser } from "../auth/lookup.server.ts";
import { addHealthCheck } from "../server/health.ts";
import { peerContext } from "./peer.server.ts";

type Context = Readonly<RouterContextProvider>;

const budgets = __ACME_RATE_LIMITS__;
const hitTimeoutMs = 1000;
let hasMissedAddress = false;

const getBudget = (name: string) => {
  const budget = Object.hasOwn(budgets, name) ? budgets[name] : undefined;
  if (!budget) {
    throw new Error(`rate limit "${name}" is not in @acme/vite's rateLimits`);
  }

  return budget;
};

export const checkRateLimitName = (name: string) => {
  getBudget(name);
};

// Outside the dev server and tests, no client address means a broken setup.
const readAddress = (request: Request, context: Context) => {
  const peer = context.get(peerContext) ?? undefined;
  const address = getClientAddress(request, peer);
  if (address !== null || __ACME_DEV_SERVER__) return address ?? "unknown";

  hasMissedAddress = true;
  return null;
};

const encoder = new TextEncoder();

// Length-prefixed, so no subject can pass for another budget's.
const hashKey = async (parts: string[]) => {
  const encoded = parts.map((part) => encoder.encode(part));
  const size = encoded.reduce((total, bytes) => total + 4 + bytes.length, 0);
  const input = new Uint8Array(size);
  const view = new DataView(input.buffer);
  let offset = 0;
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.length);
    input.set(bytes, offset + 4);
    offset += 4 + bytes.length;
  }
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Buffer.from(digest).toString("hex");
};

const withTimeout = async <Value>(promise: Promise<Value>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    const error = new Error(`timed out after ${hitTimeoutMs}ms`);
    timer = setTimeout(reject, hitTimeoutMs, error);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const renderTooMany = (retryAfter: number) => {
  const wait = retryAfter === 1 ? "a second" : `${retryAfter} seconds`;
  const body = `<h1>Too many requests</h1><p>Try again in ${escapeHtml(wait)}.</p>`;
  const response = renderPage("Too many requests", body, 429);
  response.headers.set("Retry-After", String(retryAfter));
  return response;
};

const renderUnavailable = () => {
  const body = "<h1>Unavailable</h1><p>Try again in a moment.</p>";
  return renderPage("Unavailable", body, 503);
};

const renderForbidden = (tier: Tier) => {
  const message = tier === "anonymous" ? "Sign in first." : "Sign out first.";
  const body = `<h1>Not allowed</h1><p>${message}</p>`;
  return renderPage("Not allowed", body, 403);
};

// False when the session lookup failed: never count a guessed tier.
const findUser = async (context: Context, name: string) => {
  try {
    return await getUser(context);
  } catch (error) {
    console.error(`rate limit "${name}" could not look the user up`, error);
    return false;
  }
};

// Null to go on, else the response to send.
// A `key` is counted instead of the address or user id.
export const checkLimit = async (
  context: Context,
  name: string,
  key?: string,
): Promise<Response | null> => {
  const request = getRequest(context, "a rate limit");
  const { tiers } = getBudget(name);
  const user = tiers.all ? null : await findUser(context, name);
  if (user === false) return renderUnavailable();

  const tier: Tier = tiers.all ? "all" : user ? "user" : "anonymous";
  const rule = tiers[tier];
  if (!rule) return renderForbidden(tier);

  const subject = key ?? user?.id ?? readAddress(request, context);
  if (subject === null) {
    console.error(`rate limit "${name}" found no client address`);
    return renderUnavailable();
  }

  try {
    const parts = [getRateLimitScope(), name, tier, subject];
    const hashed = await hashKey(parts);
    const hit = await withTimeout(
      hitRateLimit(rule.binding, hashed, rule.limit, rule.period),
    );
    // Not counted: the store is full and has logged so itself.
    if (hit === null) return renderUnavailable();

    return hit.allowed ? null : renderTooMany(hit.retryAfter);
  } catch (error) {
    console.error(`rate limit "${name}" failed`, error);
    return renderUnavailable();
  }
};

// These routes count posts themselves: a stolen session could use up its
// owner's default cap, and keep the owner from signing out.
const selfCountedPatterns = ["/auth/sign-out", "/auth/password"];
const appPatterns = getBudget("default").skip ?? [];
const skippedPatterns = new Set(
  [...selfCountedPatterns, ...appPatterns].map((pattern) => {
    return normalizeRoutePattern(pattern);
  }),
);

export const checkAppRoutes = ({ routes }: ServerBuild) => {
  checkSkippedRoutes(budgets, routes);
};

// `pattern` is the matched route's, so no spelling of a path can forge it.
export const checkDefaultLimit = async (context: Context, pattern: string) => {
  return skippedPatterns.has(normalizeRoutePattern(pattern))
    ? null
    : checkLimit(context, "default");
};

const allBindings = Object.values(budgets).flatMap(({ tiers }) => {
  return Object.values(tiers).map(({ binding }) => binding);
});

// Runs on import, so `/_health?full` checks the bindings in any app.
addHealthCheck("rateLimit", () => {
  if (hasMissedAddress) {
    throw new Error("a request came without the client's address");
  }

  checkRateLimits(allBindings);
});
