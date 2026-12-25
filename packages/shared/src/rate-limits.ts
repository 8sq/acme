export type Period = 10 | 60;

// A sustained rate, not a burst cap: Workers count per location, Node per
// process, so a burst can pass well over `limit`.
export interface RateLimitRule {
  limit: number;
  /**
   * Seconds: Cloudflare's binding takes only 10 or 60.
   */
  period: Period;
}

/**
 * Signed out counts by address, signed in by user id.
 *
 * A missing tier refuses its group with a 403.
 *
 * Signed-in users have no address cap: each account gets its own `user` budget.
 *
 * A request with a session cookie costs one database read, unless its page
 * already calls `getUser()`.
 */
export interface TieredBudget {
  anonymous?: RateLimitRule;
  user?: RateLimitRule;
}

/**
 * A plain rule counts every request by address.
 */
export type RateLimitBudget = RateLimitRule | TieredBudget;

export interface DefaultBudget extends TieredBudget, Partial<RateLimitRule> {
  /**
   * Full route patterns that the default cap skips, such as "/hooks/:id" for
   * `prefix("hooks", [route(":id", ...)])`. Each must match a route.
   */
  skip?: readonly string[];
}

export type RateLimitsConfig = Record<string, RateLimitBudget> & {
  default?: DefaultBudget;
};

export type Tier = "all" | "anonymous" | "user";

export interface ResolvedTier extends RateLimitRule {
  binding: string;
}

export interface ResolvedBudget {
  tiers: Partial<Record<Tier, ResolvedTier>>;
  skip?: string[];
}

export type ResolvedRateLimits = Record<string, ResolvedBudget>;

const userRule = { limit: 60, period: 60 } as const;

/**
 * acme's own budgets; an app entry of the same name changes its numbers.
 */
export const builtInBudgets: Record<string, RateLimitBudget> = {
  "auth-password-identifier": { limit: 5, period: 60 },
  "auth-password-address": { limit: 30, period: 60 },
  "auth-password-device": { limit: 5, period: 60 },
  "auth-sign-up": { limit: 10, period: 60 },
  "auth-password-change": { limit: 5, period: 60 },
  "auth-sign-out": { limit: 60, period: 60 },
  "auth-oidc-callback": { limit: 30, period: 60 },
  "auth-oidc-silent": { limit: 30, period: 60 },
  default: { anonymous: userRule, user: userRule },
};

const namePattern = /^[a-z][a-z0-9-]*$/u;
const tierNames = ["anonymous", "user"] as const;

const fail: (name: string, problem: string) => never = (name, problem) => {
  throw new Error(`rate limit "${name}" ${problem}`);
};

const isObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const checkKeys = (name: string, value: object, allowed: string[]) => {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) fail(name, `has unknown keys: ${unknown.join(", ")}`);
};

const readRule = (name: string, value: unknown): RateLimitRule => {
  if (!isObject(value)) return fail(name, "needs { limit, period }");

  checkKeys(name, value, ["limit", "period"]);
  const { limit, period } = value;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1) {
    fail(name, "needs a limit that is a positive integer");
  }
  if (period !== 10 && period !== 60) {
    fail(name, "needs a period of 10 or 60 seconds");
  }
  return { limit: limit as number, period };
};

const isPattern = (entry: unknown) => {
  return typeof entry === "string" && entry.startsWith("/");
};

const readSkip = (name: string, value: unknown) => {
  const isList = Array.isArray(value);
  const entries: unknown[] = isList ? value : [];
  if (!isList || !entries.every((entry) => isPattern(entry))) {
    fail(name, 'needs skip to be a list of route patterns, such as "/hooks/*"');
  }
  return entries as string[];
};

type Rules = Partial<Record<Tier, RateLimitRule>>;

const readRules = (name: string, value: unknown): Rules => {
  if (!isObject(value)) return fail(name, "needs { limit, period }");

  if ("limit" in value || "period" in value) {
    return { all: readRule(name, value) };
  }

  checkKeys(name, value, [...tierNames]);
  if (Object.keys(value).length === 0) {
    fail(name, "needs { limit, period }, anonymous, user or both");
  }
  const entries = tierNames
    .filter((tier) => tier in value)
    .map((tier) => [tier, readRule(`${name}.${tier}`, value[tier])]);
  return Object.fromEntries(entries) as Rules;
};

// An override keeps a built-in's tiers: a plain rule sets each of them.
const override = (name: string, builtIn: Rules, rules: Rules): Rules => {
  const { all } = rules;
  if (all && !builtIn.all) {
    const tiers = Object.keys(builtIn).map((tier) => [tier, all]);
    return Object.fromEntries(tiers) as Rules;
  }
  if (!rules.all && builtIn.all) {
    fail(name, "is built in without tiers: give it { limit, period }");
  }
  return { ...builtIn, ...rules };
};

/**
 * Upper case, `-` as `_`, then `_ANONYMOUS` or `_USER` for a tier.
 */
export const getRateLimitBinding = (name: string, tier: Tier) => {
  const base = `RATE_LIMIT_${name.toUpperCase().replaceAll("-", "_")}`;
  return tier === "all" ? base : `${base}_${tier.toUpperCase()}`;
};

const resolveBudget = (name: string, rules: Rules): ResolvedBudget => {
  const entries = Object.entries(rules).map(([tier, rule]) => {
    const binding = getRateLimitBinding(name, tier as Tier);
    return [tier, { ...rule, binding }] as const;
  });
  return { tiers: Object.fromEntries(entries) };
};

const checkBindings = (budgets: ResolvedRateLimits) => {
  const owners = new Map<string, string>();
  for (const [name, { tiers }] of Object.entries(budgets)) {
    for (const { binding } of Object.values(tiers)) {
      const owner = owners.get(binding);
      if (owner !== undefined) {
        fail(name, `and "${owner}" both bind ${binding}: rename one`);
      }
      owners.set(binding, name);
    }
  }
};

/**
 * The built-in budgets with the app's added or overriding them.
 *
 * Throws naming the first budget that is not valid.
 */
export const resolveRateLimits = (config: unknown = {}): ResolvedRateLimits => {
  if (!isObject(config)) throw new Error("rateLimits must be an object");

  const names = new Set([
    ...Object.keys(builtInBudgets),
    ...Object.keys(config),
  ]);
  const budgets: ResolvedRateLimits = {};
  for (const name of names) {
    if (!namePattern.test(name)) {
      fail(name, "must be lower case letters, digits and -, from a letter");
    }

    const value = config[name];
    if (value !== undefined && !isObject(value)) {
      fail(name, "needs { limit, period }");
    }

    const { skip, ...numbers } = value ?? {};
    if (skip !== undefined && name !== "default") {
      fail(name, "cannot skip paths: only default can");
    }

    const builtIn = Object.hasOwn(builtInBudgets, name)
      ? builtInBudgets[name]
      : undefined;
    const builtInRules = builtIn && readRules(name, builtIn);
    // `default: { skip }` alone keeps the built-in numbers.
    const hasNumbers = Object.keys(numbers).length > 0 || !builtIn;
    const appRules =
      value !== undefined && hasNumbers ? readRules(name, numbers) : undefined;
    const rules =
      builtInRules && appRules
        ? override(name, builtInRules, appRules)
        : (appRules ?? builtInRules ?? {});
    budgets[name] = resolveBudget(name, rules);
    if (skip !== undefined) budgets[name].skip = readSkip(name, skip);
  }
  checkBindings(budgets);
  return budgets;
};

/**
 * A route pattern without its outer slashes, as the default cap compares them.
 */
export const normalizeRoutePattern = (pattern: string) => {
  return pattern.replaceAll(/\/{2,}/gu, "/").replaceAll(/^\/|\/$/gu, "");
};

interface RouteEntry {
  path?: string;
  parentId?: string;
}

// As React Router joins it for middleware: each parent's path, then its own.
const getRoutePattern = (routes: Record<string, RouteEntry>, id: string) => {
  const paths: string[] = [];
  for (let route = routes[id]; route; route = routes[route.parentId ?? ""]) {
    paths.unshift(route.path ?? "");
  }
  return normalizeRoutePattern(paths.join("/"));
};

/**
 * acme's routes, by id, that the default cap skips as they count themselves.
 */
export const selfCountedRoutes: Record<string, string> = {
  "acme/auth/sign-out": "/auth/sign-out",
  "acme/auth/password": "/auth/password",
};

const checkSelfCounted = (patterns: Map<string, string>) => {
  for (const [ownId, pattern] of Object.entries(selfCountedRoutes)) {
    const ownPattern = patterns.get(ownId) ?? normalizeRoutePattern(pattern);
    if (ownPattern !== normalizeRoutePattern(pattern)) {
      throw new Error(`route "${ownId}" must be at ${pattern}`);
    }

    for (const [id, routePattern] of patterns) {
      if (id !== ownId && routePattern === normalizeRoutePattern(pattern)) {
        const reason = `only acme's own route may use ${pattern}`;
        throw new Error(`route "${id}" would have no rate limit: ${reason}`);
      }
    }
  }
};

/**
 * Throws when a `default.skip` entry matches no route, or when a route in
 * `selfCountedRoutes` is moved or shares its path with another.
 */
export const checkSkippedRoutes = (
  budgets: ResolvedRateLimits,
  routes: Record<string, RouteEntry | undefined>,
) => {
  const entries = routes as Record<string, RouteEntry>;
  const patternsById = new Map(
    Object.keys(entries).map((id) => [id, getRoutePattern(entries, id)]),
  );
  checkSelfCounted(patternsById);
  const patterns = new Set(patternsById.values());
  const unmatched = (budgets.default?.skip ?? []).filter((pattern) => {
    return !patterns.has(normalizeRoutePattern(pattern));
  });
  if (unmatched.length > 0) {
    const list = unmatched.map((pattern) => JSON.stringify(pattern)).join(", ");
    throw new Error(`rate limit "default" skips ${list}, which no route has`);
  }
};
