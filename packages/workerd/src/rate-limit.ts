import { env } from "cloudflare:workers";
import { getAddressKey, parseIp } from "@acme/shared/address";

interface Limiter {
  limit: (options: { key: string }) => Promise<{ success: boolean }>;
}

const bindings = env as Record<string, unknown>;

const isLimiter = (value: unknown): value is Limiter => {
  return typeof (value as Partial<Limiter> | undefined)?.limit === "function";
};

/**
 * The Worker name the build stamped, so previews never share production's keys.
 */
export const getRateLimitScope = () => {
  const scope = bindings.ACME_WORKER_NAME;
  if (typeof scope !== "string" || scope === "") {
    throw new Error("no ACME_WORKER_NAME var: build with @acme/vite");
  }

  return scope;
};

const getLimiter = (binding: string) => {
  const limiter = bindings[binding];
  if (!isLimiter(limiter)) {
    throw new Error(`no rate limit binding named ${binding}`);
  }

  return limiter;
};

// The binding answers only `success`, so a refusal waits out the period.
export const hitRateLimit = async (
  binding: string,
  key: string,
  _limit: number,
  periodSeconds: number,
) => {
  const { success } = await getLimiter(binding).limit({ key });
  return { allowed: success, retryAfter: success ? 0 : periodSeconds };
};

/**
 * Throws on a missing binding; never calls `limit()`, which would count.
 */
export const checkRateLimits = (names: readonly string[]) => {
  getRateLimitScope();
  for (const name of names) getLimiter(name);
};

// Cloudflare sets CF-Connecting-IP itself, whatever the client sends.
export const getClientAddress = (request: Request, _peer?: string) => {
  const header = request.headers.get("CF-Connecting-IP");
  if (header === null) return null;

  const address = parseIp(header);
  return address ? getAddressKey(address) : "unknown";
};
