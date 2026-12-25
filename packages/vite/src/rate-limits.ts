import { createHash } from "node:crypto";
import type { ResolvedRateLimits } from "@acme/shared/rate-limits";
import type { Plugin } from "vite";

export {
  type RateLimitsConfig,
  resolveRateLimits,
} from "@acme/shared/rate-limits";

export const createRateLimitsPlugin = (budgets: ResolvedRateLimits): Plugin => {
  const define = { __ACME_RATE_LIMITS__: JSON.stringify(budgets) };
  return { name: "acme:rate-limits", config: () => ({ define }) };
};

// Cloudflare takes any positive integer; low ids stay free for hand use.
const firstNamespaceId = 1_000_000_000n;
const namespaceIdCount = 1_000_000_000n;

const lengthPrefix = (parts: string[]) => {
  return parts.map((part) => `${Buffer.byteLength(part)}:${part}`).join("");
};

// Bindings sharing an id share counters, across Workers too.
// So an id changes with the Worker, budget, tier, limit or period.
export const getNamespaceId = (parts: string[]) => {
  const digest = createHash("sha256").update(lengthPrefix(parts)).digest();
  const offset = digest.readBigUInt64BE() % namespaceIdCount;
  return String(firstNamespaceId + offset);
};

interface RateLimitBinding {
  name: string;
  namespace_id: string;
  simple: { limit: number; period: number };
}

export const checkNamespaceIds = (bindings: RateLimitBinding[]) => {
  const owners = new Map<string, string>();
  for (const { name, namespace_id: id } of bindings) {
    const owner = owners.get(id);
    if (owner !== undefined) {
      const message = `rate limits ${owner} and ${name} got the same namespace id ${id}: rename one`;
      throw new Error(message);
    }

    owners.set(id, name);
  }
};

export const getRateLimitBindings = (
  budgets: ResolvedRateLimits,
  worker: string,
) => {
  const bindings = Object.entries(budgets).flatMap(([name, { tiers }]) => {
    return Object.entries(tiers).map(([tier, { binding, limit, period }]) => {
      const parts = [worker, name, tier, String(limit), String(period)];
      return {
        name: binding,
        namespace_id: getNamespaceId(parts),
        simple: { limit, period },
      };
    });
  });
  checkNamespaceIds(bindings);
  return bindings;
};
