import {
  type ActionFunctionArgs,
  createRequestHandler,
  type MiddlewareFunction,
  RouterContextProvider,
  type ServerBuild,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtime } from "#runtime";
import { getDb } from "#runtime/db";
import {
  authMiddleware,
  findOrCreateUser,
  getUser,
  signIn,
} from "../auth/index.server.ts";
import { createAuth } from "../auth/migrations.server.ts";
import { getAuthDb } from "../auth/users.server.ts";
import { runHealthChecks } from "../server/health.ts";
import { limit, rateLimit } from "./index.server.ts";
import { peerContext } from "./peer.server.ts";

declare module "./index.server.ts" {
  interface RateLimits {
    "test-plain": true;
    "test-tiers": true;
    "test-members": true;
    "test-guests": true;
  }
}

type Action = (args: ActionFunctionArgs) => unknown;

interface App {
  middleware?: MiddlewareFunction<Response>[];
  action?: Action;
  hasAuthMiddleware?: boolean;
  path?: string;
  isPage?: boolean;
}

interface Sending {
  url?: string;
  method?: string;
}

const createApp = ({
  middleware = [],
  action = () => "ok",
  hasAuthMiddleware = true,
  path = "resource",
  isPage = false,
}: App) => {
  const build = {
    entry: {
      module: {
        default: () => new Response("page"),
        handleError: () => undefined,
      },
    },
    routes: {
      root: {
        id: "root",
        path: "",
        module: {
          default: () => null,
          middleware: hasAuthMiddleware ? [authMiddleware] : [],
        },
      },
      resource: {
        id: "resource",
        path,
        parentId: "root",
        module: isPage
          ? { action, middleware, default: () => null }
          : { action, middleware },
      },
    },
    assets: { routes: {}, entry: { imports: [], module: "" }, version: "1" },
    basename: "/",
    future: {},
    ssr: true,
    prerender: [],
    routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
  };
  const handle = createRequestHandler(build as unknown as ServerBuild, "test");
  return (
    address: string | null,
    cookie = "",
    { url = "/resource", method = "POST" }: Sending = {},
  ) => {
    const headers = new Headers({
      "Content-Type": "application/x-www-form-urlencoded",
    });
    if (cookie !== "") headers.set("Cookie", cookie);
    // Workers read the header, Node the socket's address.
    if (address !== null) headers.set("CF-Connecting-IP", address);
    const context = new RouterContextProvider();
    if (address !== null) context.set(peerContext, address);
    const request = new Request(`http://ygoma.test${url}`, {
      method,
      headers,
    });
    return handle(request, context);
  };
};

// The Node store outlives each case: every case counts its own addresses.
let addressCount = 0;
const createAddress = () => {
  addressCount += 1;
  return `198.51.100.${addressCount}`;
};

const signInUser = async (subject: string) => {
  const user = await findOrCreateUser({
    provider: "google",
    subject,
    name: subject,
  });
  const setCookie = await signIn(new Request("http://ygoma.test/"), user.id);
  return { user, cookie: setCookie.split(";")[0] ?? "" };
};

const post = async (send: () => Promise<Response>, count: number) => {
  const statuses: number[] = [];
  for (let index = 0; index < count; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- counted in order
    statuses.push((await send()).status);
  }
  return statuses;
};

const bindings = runtime.env;
const isWorkerd = runtime.name === "workerd";

const resetTables = async () => {
  await createAuth.down(getDb("default")).catch(() => undefined);
  await createAuth.up(getDb("default"));
  // At a window's start, so no window ends within a case.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2100-01-01T00:00:00Z") });
};

const restore = () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
};

describe("rateLimit", () => {
  beforeEach(resetTables);
  afterEach(restore);

  it("refuses past the limit with a 429 page", async () => {
    const send = createApp({ middleware: [rateLimit("test-plain")] });
    const address = createAddress();
    const statuses = await post(() => send(address), 2);
    const refused = await send(address);

    expect(statuses).toEqual([200, 200]);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(refused.headers.get("Cache-Control")).toBe("private, no-store");
    expect(refused.headers.get("Content-Type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(await refused.text()).toContain("<p>Try again in 60 seconds.</p>");
  });

  it("counts each address apart, signed in or not", async () => {
    const send = createApp({ middleware: [rateLimit("test-plain")] });
    const { cookie } = await signInUser("ada");
    const first = createAddress();
    await post(() => send(first, cookie), 2);

    expect(await post(() => send(first), 1)).toEqual([429]);
    expect(await post(() => send(createAddress(), cookie), 2)).toEqual([
      200, 200,
    ]);
  });

  it("counts signed-out requests by address, signed-in ones by user", async () => {
    const send = createApp({ middleware: [rateLimit("test-tiers")] });
    const ada = await signInUser("ada");
    const grace = await signInUser("grace");
    const address = createAddress();
    const anonymous = await post(() => send(address), 2);
    const signedIn = [
      ...(await post(() => send(address, ada.cookie), 2)),
      ...(await post(() => send(createAddress(), ada.cookie), 1)),
      ...(await post(() => send(address, grace.cookie), 1)),
    ];

    expect(anonymous).toEqual([200, 429]);
    expect(signedIn).toEqual([200, 200, 429, 200]);
  });

  it("waits out each tier's own period", async () => {
    const send = createApp({ middleware: [rateLimit("test-tiers")] });
    const address = createAddress();
    await send(address);
    const refused = await send(address);

    expect(refused.headers.get("Retry-After")).toBe("10");
  });

  it("refuses with a 403 the group a budget has no tier for, uncounted", async () => {
    const members = createApp({ middleware: [rateLimit("test-members")] });
    const guests = createApp({ middleware: [rateLimit("test-guests")] });
    const { cookie } = await signInUser("ada");
    const address = createAddress();
    const signedOut = await members(address);
    const signedIn = await guests(address, cookie);

    expect(signedOut.status).toBe(403);
    expect(await signedOut.text()).toContain("Sign in first.");
    expect(signedIn.status).toBe(403);
    expect(await signedIn.text()).toContain("Sign out first.");
    expect(await post(() => guests(address), 2)).toEqual([200, 429]);
  });

  it("reuses the request's user lookup", async () => {
    const { user, cookie } = await signInUser("ada");
    const send = createApp({
      middleware: [rateLimit("test-tiers")],
      action: async ({ context }) => {
        await getAuthDb().deleteFrom("sessions").execute();
        return Response.json(await getUser(context));
      },
    });
    const response = await send(createAddress(), cookie);

    expect(await response.json()).toEqual(user);
  });

  it.each(["test-missing", "constructor"])(
    "throws for %s, missing from the config",
    (name) => {
      expect(() => rateLimit(name as "test-plain")).toThrow(
        `rate limit "${name}" is not in @acme/vite's rateLimits`,
      );
    },
  );

  it("fails the request without authMiddleware on the root route", async () => {
    const action = vi.fn(() => "ok");
    const middleware = [rateLimit("test-plain")];
    const send = createApp({ middleware, action, hasAuthMiddleware: false });
    const response = await send(createAddress());

    expect(response.status).toBe(500);
    expect(action).not.toHaveBeenCalled();
  });

  // Tests count as the dev server, where requests may lack an address.
  it("counts requests without an address in the dev server as one", async () => {
    const send = createApp({ middleware: [rateLimit("test-guests")] });
    const statuses = await post(() => send(null), 2);

    expect(statuses).toEqual([200, 429]);
  });
});

describe("limit", () => {
  beforeEach(resetTables);
  afterEach(restore);

  it("counts a key of the action's choosing", async () => {
    const key = `tournament-${createAddress()}`;
    const send = createApp({
      action: async ({ context }) =>
        (await limit(context, "test-plain", { key })) ?? "ok",
    });
    const statuses = [
      ...(await post(() => send(createAddress()), 1)),
      ...(await post(() => send(createAddress()), 2)),
    ];

    expect(statuses).toEqual([200, 200, 429]);
  });

  it("picks the tier by who is signed in, even with a key", async () => {
    const { cookie } = await signInUser("ada");
    const key = `search-${createAddress()}`;
    const send = createApp({
      action: async ({ context }) =>
        (await limit(context, "test-tiers", { key })) ?? "ok",
    });
    const anonymous = await post(() => send(createAddress()), 2);
    const signedIn = await post(() => send(createAddress(), cookie), 3);

    expect(anonymous).toEqual([200, 429]);
    expect(signedIn).toEqual([200, 200, 429]);
  });

  it("throws without authMiddleware", async () => {
    const context = new RouterContextProvider();

    await expect(limit(context, "test-plain")).rejects.toThrow(
      "a rate limit needs authMiddleware on the root route",
    );
  });
});

const swapBinding = (name: string, value?: unknown) => {
  const original = bindings[name];
  bindings[name] = value;
  return () => {
    bindings[name] = original;
  };
};

describe.runIf(isWorkerd)("a broken binding", () => {
  beforeEach(resetTables);
  afterEach(restore);

  it.each([
    ["missing", undefined],
    ["throwing", { limit: () => Promise.reject(new Error("down")) }],
    ["hanging", { limit: () => Promise.withResolvers().promise }],
  ])(
    "answers 503 when %s, never letting the request through",
    async (_name, value) => {
      const error = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const restoreBinding = swapBinding("RATE_LIMIT_TEST_PLAIN", value);
      const action = vi.fn(() => "ok");
      const send = createApp({ middleware: [rateLimit("test-plain")], action });
      try {
        const response = await send(createAddress());

        expect(response.status).toBe(503);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(action).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(
          'rate limit "test-plain" failed',
          expect.any(Error),
        );
      } finally {
        restoreBinding();
      }
    },
  );

  it("fails the health check, which never counts", async () => {
    const limitCalls = vi.fn();
    const restoreBinding = swapBinding("RATE_LIMIT_DEFAULT_USER");
    const restoreOther = swapBinding("RATE_LIMIT_TEST_PLAIN", {
      limit: limitCalls,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const broken = await runHealthChecks();
      restoreBinding();
      const fixed = await runHealthChecks();

      expect(broken.checks.rateLimit).toBe("fail");
      expect(fixed.checks.rateLimit).toBe("pass");
      expect(limitCalls).not.toHaveBeenCalled();
    } finally {
      restoreBinding();
      restoreOther();
    }
  });
});

describe.runIf(!isWorkerd)("a full store", () => {
  beforeEach(resetTables);
  afterEach(restore);

  it("answers 503, leaving the log to the store", async () => {
    const error = vi.spyOn(console, "error").mockReturnValue();
    const { hitRateLimit } = await import("#runtime/rate-limit");
    vi.mocked(hitRateLimit).mockResolvedValueOnce(null);
    const action = vi.fn(() => "ok");
    const send = createApp({ action });
    const response = await send(createAddress());

    expect(response.status).toBe(503);
    expect(action).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe.runIf(!isWorkerd)("a connection already closed", () => {
  beforeEach(resetTables);
  afterEach(restore);

  it("is counted, and leaves the health check passing", async () => {
    vi.spyOn(console, "warn").mockReturnValue();
    const send = createApp({ middleware: [rateLimit("test-plain")] });
    const statuses = await post(() => send(""), 3);
    const { checks } = await runHealthChecks();

    expect(statuses).toEqual([200, 200, 429]);
    expect(checks.rateLimit).toBe("pass");
  });
});

describe("the default rate limit", () => {
  beforeEach(resetTables);
  afterEach(restore);

  it("refuses a 61st post from one address", async () => {
    const send = createApp({});
    const address = createAddress();
    const statuses = await post(() => send(address), 61);

    expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
    expect(await post(() => send(createAddress()), 1)).toEqual([200]);
  });

  it("counts a signed-in user apart from the address", async () => {
    const send = createApp({});
    const { cookie } = await signInUser("ada");
    const address = createAddress();
    await post(() => send(address), 60);
    const signedIn = await post(() => send(address, cookie), 61);

    expect(signedIn.slice(0, 60).every((status) => status === 200)).toBe(true);
    expect(signedIn[60]).toBe(429);
  });

  it("counts every method but GET, HEAD and OPTIONS", async () => {
    const send = createApp({ action: () => new Response("ok") });
    const address = createAddress();
    const reads = await Promise.all(
      ["GET", "HEAD", "OPTIONS"].map(async (method) => {
        const responses = await post(() => send(address, "", { method }), 61);
        return responses.at(-1);
      }),
    );
    const writes = await Promise.all(
      ["PUT", "patch", "DELETE"].map(async (method) => {
        const writer = createAddress();
        const responses = await post(() => send(writer, "", { method }), 61);
        return responses.at(-1);
      }),
    );

    expect(reads.includes(429)).toBe(false);
    expect(writes).toEqual([429, 429, 429]);
  });

  it("refuses a client-side post as a route error", async () => {
    const send = createApp({ isPage: true });
    const address = createAddress();
    const options = { url: "/resource.data" };
    const statuses = await post(() => send(address, "", options), 60);
    const refused = await send(address, "", options);

    expect(statuses.every((status) => status === 200)).toBe(true);
    expect(refused.status).toBe(429);
    // Without it, the client reads the body as an error, not as turbo-stream.
    expect(refused.headers.has("X-Remix-Response")).toBe(false);
    expect(refused.headers.get("Cache-Control")).toContain("no-store");
  });

  it("skips the route patterns the app lists", async () => {
    const send = createApp({ path: "hooks/*" });
    const address = createAddress();
    const options = { url: "/hooks/github" };
    const statuses = await post(() => send(address, "", options), 61);

    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  it("answers 503 when the session lookup fails", async () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const action = vi.fn(() => "ok");
    const send = createApp({ action });
    const { cookie } = await signInUser("ada");
    await createAuth.down(getDb("default"));
    const response = await send(createAddress(), cookie);

    expect(response.status).toBe(503);
    expect(action).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      'rate limit "default" could not look the user up',
      expect.any(Error),
    );
  });
});
