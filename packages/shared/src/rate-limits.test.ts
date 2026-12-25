import { describe, expect, it } from "vitest";
import {
  builtInBudgets,
  checkSkippedRoutes,
  resolveRateLimits,
} from "./rate-limits.ts";

const resolve = (config: unknown) => {
  return () => resolveRateLimits(config);
};

describe("resolveRateLimits", () => {
  it("binds each tier of the built-in budgets", () => {
    const budgets = resolveRateLimits();

    expect(Object.keys(budgets)).toEqual(Object.keys(builtInBudgets));
    expect(budgets["auth-sign-up"]).toEqual({
      tiers: {
        all: { limit: 10, period: 60, binding: "RATE_LIMIT_AUTH_SIGN_UP" },
      },
    });
    expect(budgets.default).toEqual({
      tiers: {
        anonymous: {
          limit: 60,
          period: 60,
          binding: "RATE_LIMIT_DEFAULT_ANONYMOUS",
        },
        user: { limit: 60, period: 60, binding: "RATE_LIMIT_DEFAULT_USER" },
      },
    });
  });

  it("takes a name that every object inherits", () => {
    const rule = { limit: 5, period: 60 };
    const budgets = resolveRateLimits({ constructor: rule });

    expect(budgets.constructor).toEqual({
      tiers: { all: { ...rule, binding: "RATE_LIMIT_CONSTRUCTOR" } },
    });
  });

  it("adds the app's budgets, plain or with tiers", () => {
    const budgets = resolveRateLimits({
      search: {
        anonymous: { limit: 10, period: 60 },
        user: { limit: 60, period: 10 },
      },
      "create-tournament": { limit: 5, period: 60 },
      "members-only": { user: { limit: 3, period: 10 } },
    });

    expect(budgets.search?.tiers).toEqual({
      anonymous: {
        limit: 10,
        period: 60,
        binding: "RATE_LIMIT_SEARCH_ANONYMOUS",
      },
      user: { limit: 60, period: 10, binding: "RATE_LIMIT_SEARCH_USER" },
    });
    expect(budgets["create-tournament"]?.tiers).toEqual({
      all: { limit: 5, period: 60, binding: "RATE_LIMIT_CREATE_TOURNAMENT" },
    });
    expect(budgets["members-only"]?.tiers).toEqual({
      user: { limit: 3, period: 10, binding: "RATE_LIMIT_MEMBERS_ONLY_USER" },
    });
  });

  it("lets the app change a built-in's numbers, never its tiers", () => {
    const budgets = resolveRateLimits({
      "auth-sign-up": { limit: 3, period: 10 },
      default: { user: { limit: 120, period: 60 } },
    });
    const plain = resolveRateLimits({ default: { limit: 30, period: 10 } });

    expect(budgets["auth-sign-up"]?.tiers.all).toMatchObject({
      limit: 3,
      period: 10,
    });
    expect(budgets.default?.tiers).toMatchObject({
      anonymous: { limit: 60, period: 60 },
      user: { limit: 120, period: 60 },
    });
    expect(plain.default?.tiers).toEqual({
      anonymous: {
        limit: 30,
        period: 10,
        binding: "RATE_LIMIT_DEFAULT_ANONYMOUS",
      },
      user: { limit: 30, period: 10, binding: "RATE_LIMIT_DEFAULT_USER" },
    });
    expect(
      resolve({ "auth-sign-up": { user: { limit: 3, period: 10 } } }),
    ).toThrow('rate limit "auth-sign-up" is built in without tiers');
  });

  it("keeps the default cap's paths to skip, with its numbers", () => {
    const budgets = resolveRateLimits({ default: { skip: ["/webhooks/*"] } });

    expect(budgets.default).toEqual({
      ...resolveRateLimits().default,
      skip: ["/webhooks/*"],
    });
  });

  it.each([
    [{ Search: { limit: 1, period: 60 } }, '"Search" must be lower case'],
    [{ "9lives": { limit: 1, period: 60 } }, '"9lives" must be lower case'],
    [
      { search_all: { limit: 1, period: 60 } },
      '"search_all" must be lower case',
    ],
    [{ search: 5 }, '"search" needs { limit, period }'],
    [
      { search: {} },
      '"search" needs { limit, period }, anonymous, user or both',
    ],
    [
      { search: { limit: 0, period: 60 } },
      '"search" needs a limit that is a positive integer',
    ],
    [
      { search: { limit: 1.5, period: 60 } },
      '"search" needs a limit that is a positive',
    ],
    [
      { search: { limit: "5", period: 60 } },
      '"search" needs a limit that is a positive',
    ],
    [{ search: { limit: 5 } }, '"search" needs a period of 10 or 60 seconds'],
    [
      { search: { limit: 5, period: 30 } },
      '"search" needs a period of 10 or 60 seconds',
    ],
    [
      { search: { limit: 5, period: 60, burst: 2 } },
      '"search" has unknown keys: burst',
    ],
    [
      { search: { anonymous: { limit: 5, period: 60 }, users: {} } },
      "has unknown keys: users",
    ],
    [
      { search: { user: { limit: 5, period: 15 } } },
      '"search.user" needs a period of 10',
    ],
    [
      { search: { limit: 5, period: 60, skip: [] } },
      '"search" cannot skip paths',
    ],
    [{ default: { skip: "/webhooks" } }, '"default" needs skip to be a list'],
    [{ default: { skip: [1] } }, '"default" needs skip to be a list'],
    [{ default: { skip: ["webhooks/*"] } }, "a list of route patterns"],
  ])("refuses %j", (config, message) => {
    expect(resolve(config)).toThrow(message);
  });

  it("refuses two budgets that would share a binding", () => {
    const config = {
      search: { anonymous: { limit: 5, period: 60 } },
      "search-anonymous": { limit: 5, period: 60 },
    };

    expect(resolve(config)).toThrow(
      'rate limit "search-anonymous" and "search" both bind RATE_LIMIT_SEARCH_ANONYMOUS',
    );
  });

  it("refuses a config that is not an object", () => {
    expect(resolve([])).toThrow("rateLimits must be an object");
  });
});

describe("checkSkippedRoutes", () => {
  const routes = {
    root: { path: "" },
    hooks: { path: "hooks/", parentId: "root" },
    hook: { path: ":id", parentId: "hooks" },
    layout: { parentId: "root" },
    feed: { path: "feed/*", parentId: "layout" },
  };
  const check = (skip: string[]) => {
    const budgets = resolveRateLimits({ default: { skip } });
    return () => {
      checkSkippedRoutes(budgets, routes);
    };
  };

  it("takes full patterns, joined through parents as React Router does", () => {
    expect(
      check(["/hooks/:id", "/hooks/:id/", "/feed/*", "/hooks"]),
    ).not.toThrow();
  });

  it("throws for an entry that matches no route", () => {
    expect(check(["/hooks/:id", "/:id", "/feed"])).toThrow(
      'rate limit "default" skips "/:id", "/feed", which no route has',
    );
  });

  it.each([
    ["at sign-out", { mine: { path: "/auth/sign-out/" } }],
    [
      "nested at password",
      { auth: { path: "auth" }, mine: { path: "password", parentId: "auth" } },
    ],
    [
      "beside acme's own",
      {
        "acme/auth/password": { path: "auth/password" },
        mine: { path: "auth/password" },
      },
    ],
    [
      "that is an index of acme's own",
      {
        "acme/auth/password": { path: "auth/password" },
        mine: { parentId: "acme/auth/password" },
      },
    ],
    [
      "that is a layout",
      {
        mine: { path: "auth/password" },
        child: { path: "more", parentId: "mine" },
      },
    ],
  ])("throws for an app's route %s", (_name, appRoutes) => {
    const budgets = resolveRateLimits();
    expect(() => {
      checkSkippedRoutes(budgets, appRoutes);
    }).toThrow('route "mine" would have no rate limit');
  });

  it("throws when acme's own route is moved", () => {
    const budgets = resolveRateLimits();
    const moved = {
      app: { path: "app" },
      "acme/auth/sign-out": { path: "auth/sign-out", parentId: "app" },
    };
    expect(() => {
      checkSkippedRoutes(budgets, moved);
    }).toThrow('route "acme/auth/sign-out" must be at /auth/sign-out');
  });

  // The default cap compares patterns as written, so it counts all of these.
  it.each(["auth/:action", "auth/password?", "Auth/Password", "auth/*"])(
    "takes an app's route at %s",
    (path) => {
      const budgets = resolveRateLimits();
      expect(() => {
        checkSkippedRoutes(budgets, { mine: { path } });
      }).not.toThrow();
    },
  );

  it("passes with nothing to skip", () => {
    const budgets = resolveRateLimits();
    expect(() => {
      checkSkippedRoutes(budgets, routes);
    }).not.toThrow();
  });
});
