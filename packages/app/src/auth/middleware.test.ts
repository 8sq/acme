import {
  type ActionFunctionArgs,
  createRequestHandler,
  data,
  type LoaderFunctionArgs,
  type MiddlewareFunction,
  redirect,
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
  signOut,
} from "./index.server.ts";
import { createAuth } from "./migrations.server.ts";
import { getAuthDb } from "./users.server.ts";

type Handler = (args: LoaderFunctionArgs | ActionFunctionArgs) => unknown;

interface App {
  loader?: Handler;
  action?: Handler;
  hasMiddleware?: boolean;
  childMiddleware?: MiddlewareFunction<Response>;
}

const privateCache = "private, no-store";
const publicHeaders = { "Cache-Control": "public, max-age=60" };

// A page at /page and a resource route at /resource share the handlers.
const createApp = ({
  loader,
  action,
  hasMiddleware = true,
  childMiddleware,
}: App) => {
  const route = (id: string, path: string, module: object) => {
    return { id, path, parentId: "root", module };
  };
  const middleware = childMiddleware ? [childMiddleware] : [];
  const handlers = { loader, action, middleware };
  const build = {
    entry: {
      module: {
        default: (_request: Request, status: number, headers: Headers) => {
          return new Response("page", { status, headers });
        },
        handleError: () => undefined,
      },
    },
    routes: {
      root: {
        id: "root",
        path: "",
        module: {
          default: () => null,
          middleware: hasMiddleware ? [authMiddleware] : [],
        },
      },
      page: route("page", "page", {
        ...handlers,
        default: () => null,
        headers: () => publicHeaders,
      }),
      resource: route("resource", "resource", handlers),
    },
    assets: { routes: {}, entry: { imports: [], module: "" }, version: "1" },
    basename: "/",
    future: {},
    ssr: true,
    prerender: [],
    routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
  };
  return createRequestHandler(build as unknown as ServerBuild, "test");
};

const createRequest = (
  path: string,
  { cookie = "", ...init }: RequestInit & { cookie?: string } = {},
) => {
  const headers = new Headers(init.headers);
  if (cookie !== "") headers.set("Cookie", cookie);
  return new Request(`http://ygoma.test${path}`, { ...init, headers });
};

const toCookie = (setCookie: string) => setCookie.split(";")[0] ?? "";

const signInAda = async () => {
  const ada = { provider: "google", subject: "1", name: "Ada" };
  const user = await findOrCreateUser(ada);
  const setCookie = await signIn(createRequest("/"), user.id);
  return { user, cookie: toCookie(setCookie) };
};

const getExpiries = async () => {
  const query = getAuthDb().selectFrom("sessions").select("expires_at");
  const rows = await query.execute();
  return rows.map((row) => row.expires_at);
};

const setTime = (time: string) => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(time) });
};

const readUser: Handler = async ({ context }) => {
  return { user: await getUser(context) };
};

const dropTables = async () => {
  await createAuth.down(getDb("default"));
};

const resetTables = async () => {
  // Fails when a case, or no case yet, left no tables.
  await dropTables().catch(() => undefined);
  await createAuth.up(getDb("default"));
};

// The shell running the tests may set PUBLIC_ORIGIN.
runtime.publicOrigin = null;

const restore = () => {
  runtime.publicOrigin = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

describe("getUser", () => {
  beforeEach(resetTables);
  afterEach(restore);

  it("gives the signed-in user", async () => {
    const { user, cookie } = await signInAda();
    const app = createApp({ loader: readUser });
    const response = await app(createRequest("/resource", { cookie }));

    expect(await response.json()).toEqual({ user });
  });

  it("looks the session up once, however often it is called", async () => {
    const { user, cookie } = await signInAda();
    const app = createApp({
      loader: async ({ context }) => {
        const users = await Promise.all([getUser(context), getUser(context)]);
        await getAuthDb().deleteFrom("sessions").execute();
        return [...users, await getUser(context)];
      },
    });
    const response = await app(createRequest("/resource", { cookie }));

    expect(await response.json()).toEqual([user, user, user]);
  });

  it("runs no query when it is not called", async () => {
    const { cookie } = await signInAda();
    setTime("2100-01-01");
    const app = createApp({ loader: () => "ok" });
    await dropTables();
    const response = await app(createRequest("/page", { cookie }));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it.each([
    { name: "none", change: () => "" },
    { name: "garbage", change: () => "session=garbage" },
    { name: "empty", change: () => "session=" },
    { name: "oversized", change: (cookie: string) => cookie.repeat(90) },
    { name: "duplicate", change: (cookie: string) => `${cookie}; ${cookie}` },
    { name: "unknown", change: () => `session=${"a".repeat(43)}` },
  ])("gives no user for a cookie that is $name", async ({ change }) => {
    const { cookie } = await signInAda();
    const app = createApp({ loader: readUser });
    const request = createRequest("/resource", { cookie: change(cookie) });
    const response = await app(request);

    expect(await response.json()).toEqual({ user: null });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("Cache-Control")).toBe(privateCache);
  });

  it("throws without the middleware", async () => {
    const app = createApp({ loader: readUser, hasMiddleware: false });
    const response = await app(createRequest("/resource"));

    expect(await response.text()).toContain("needs authMiddleware");
  });

  it("throws on a first call after the handler returned", async () => {
    const { promise: isAnswered, resolve: setAnswered } =
      Promise.withResolvers<boolean>();
    let late: Promise<unknown> = Promise.resolve();
    const app = createApp({
      loader: ({ context }) => {
        late = isAnswered.then(() => getUser(context));
        return "ok";
      },
    });
    await app(createRequest("/resource"));
    setAnswered(true);

    await expect(late).rejects.toThrow("after the loaders and actions");
  });

  it("awaits a lookup the handler left pending", async () => {
    setTime("2026-01-01");
    const { cookie } = await signInAda();
    setTime("2026-01-10");
    const app = createApp({
      loader: ({ context }) => ({ user: getUser(context) }),
    });
    const response = await app(createRequest("/page.data", { cookie }));

    expect(response.headers.get("Cache-Control")).toBe(privateCache);
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });

  it("is an error, not a missing user, when the database fails", async () => {
    const { cookie } = await signInAda();
    const app = createApp({ loader: readUser });
    await dropTables();
    const response = await app(createRequest("/page", { cookie }));

    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe(privateCache);
  });
});

describe("session renewal", () => {
  beforeEach(resetTables);
  afterEach(restore);

  it.each([
    { name: "a day in", time: "2026-01-02T00:00:00.000Z", isRenewed: false },
    { name: "past a day", time: "2026-01-02T00:00:00.001Z", isRenewed: true },
    { name: "near expiry", time: "2026-01-30T23:59:59.999Z", isRenewed: true },
    { name: "expired", time: "2026-01-31T00:00:00.000Z", isRenewed: false },
  ])("at $name, renews: $isRenewed", async ({ time, isRenewed }) => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    setTime("2026-01-01");
    const { cookie } = await signInAda();
    const before = await getExpiries();
    setTime(time);
    const app = createApp({ loader: readUser });
    const response = await app(createRequest("/page", { cookie }));
    const expiry = new Date(Date.parse(time) + 30 * 24 * 60 * 60 * 1000);
    const renewedCookie = `${cookie}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax; Secure`;

    expect(await getExpiries()).toEqual(
      isRenewed ? [expiry.toISOString()] : before,
    );
    expect(response.headers.getSetCookie()).toEqual(
      isRenewed ? [renewedCookie] : [],
    );
  });

  it("does not bring back a session signed out meanwhile", async () => {
    setTime("2026-01-01");
    const { cookie } = await signInAda();
    setTime("2026-01-10");
    const app = createApp({
      loader: async ({ context }) => {
        await getUser(context);
        await signOut(createRequest("/", { cookie }));
        return "ok";
      },
    });
    const response = await app(createRequest("/resource", { cookie }));

    expect(await getExpiries()).toEqual([]);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("does not bring back a session that expired meanwhile", async () => {
    setTime("2026-01-01");
    const { cookie } = await signInAda();
    setTime("2026-01-30");
    const before = await getExpiries();
    const app = createApp({
      loader: async ({ context }) => {
        await getUser(context);
        setTime("2026-02-01");
        return "ok";
      },
    });
    const response = await app(createRequest("/resource", { cookie }));

    expect(await getExpiries()).toEqual(before);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it.each([
    {
      name: "sign-in",
      change: async (request: Request, userId: string) => {
        return signIn(request, userId);
      },
    },
    {
      name: "sign-in that keeps the old session",
      change: async (_request: Request, userId: string) => {
        return signIn(createRequest("/"), userId);
      },
    },
    {
      name: "sign-out",
      change: async (request: Request) => signOut(request),
    },
  ])("leaves the cookie of a $name alone", async ({ change }) => {
    setTime("2026-01-01");
    const { user, cookie } = await signInAda();
    setTime("2026-01-10");
    let setCookie = "";
    const app = createApp({
      action: async ({ request, context }) => {
        await getUser(context);
        setCookie = await change(request, user.id);
        return redirect("/", { headers: { "Set-Cookie": setCookie } });
      },
    });
    const request = createRequest("/page", { method: "POST", cookie });
    const response = await app(request);

    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie()).toEqual([setCookie]);
    expect(response.headers.get("Cache-Control")).toBe(privateCache);
  });

  it("still answers when renewing fails", async () => {
    const logError = vi.spyOn(console, "error").mockReturnValue();
    setTime("2026-01-01");
    const { cookie } = await signInAda();
    setTime("2026-01-10");
    const app = createApp({
      loader: async ({ context }) => {
        await getUser(context);
        await dropTables();
        return "ok";
      },
    });
    const response = await app(createRequest("/resource", { cookie }));

    expect(await response.text()).toBe("ok");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(logError).toHaveBeenCalledOnce();
  });
});

const outcomes: { name: string; status: number; finish: () => unknown }[] = [
  { name: "a value", status: 200, finish: () => "ok" },
  { name: "a returned redirect", status: 302, finish: () => redirect("/") },
  {
    name: "a redirect with immutable headers",
    status: 302,
    finish: () => Response.redirect("http://ygoma.test/"),
  },
  {
    name: "a thrown redirect",
    status: 302,
    finish: () => {
      // oxlint-disable-next-line typescript/only-throw-error -- as apps do
      throw redirect("/");
    },
  },
  {
    name: "thrown data()",
    status: 404,
    finish: () => {
      // oxlint-disable-next-line typescript/only-throw-error -- as apps do
      throw data("missing", { status: 404, headers: publicHeaders });
    },
  },
  {
    name: "an error",
    status: 500,
    finish: () => {
      throw new Error("broken on purpose");
    },
  },
];
const targets = [
  { target: "GET /page", path: "/page", method: "GET" },
  { target: "HEAD /page", path: "/page", method: "HEAD" },
  { target: "GET /page.data", path: "/page.data", method: "GET" },
  { target: "GET /resource", path: "/resource", method: "GET" },
];
const cases = outcomes.flatMap((outcome) => {
  return targets.map((target) => ({ ...outcome, ...target }));
});

describe("response headers", () => {
  beforeEach(resetTables);
  afterEach(restore);

  it.each(cases)(
    "are private and renew the cookie on $name from $target",
    async ({ status, finish, path, method }) => {
      setTime("2026-01-01");
      const { cookie } = await signInAda();
      setTime("2026-01-10");
      const app = createApp({
        loader: async ({ context }) => {
          await getUser(context);
          return finish();
        },
      });
      const response = await app(createRequest(path, { method, cookie }));
      // Single fetch wraps a redirect in a 202.
      const isWrapped = path.endsWith(".data") && status === 302;

      expect(response.status).toBe(isWrapped ? 202 : status);
      expect(response.headers.get("Cache-Control")).toBe(privateCache);
      expect(response.headers.getSetCookie()).toEqual([
        expect.stringContaining(`${cookie}; Max-Age=2592000`),
      ]);
    },
  );

  it.each(["/page", "/resource"])(
    "are private when a later middleware redirects from %s",
    async (path) => {
      const app = createApp({
        loader: () => "ok",
        childMiddleware: async ({ context }) => {
          // oxlint-disable-next-line typescript/only-throw-error -- as apps do
          if ((await getUser(context)) === null) throw redirect("/login");
        },
      });
      const response = await app(createRequest(path));

      expect(response.status).toBe(302);
      expect(response.headers.get("Cache-Control")).toBe(privateCache);
    },
  );

  it("carry the cookie once on a sign-in from a .data post", async () => {
    const { user } = await signInAda();
    let setCookie = "";
    const app = createApp({
      action: async ({ request }) => {
        setCookie = await signIn(request, user.id);
        return redirect("/", { headers: { "Set-Cookie": setCookie } });
      },
    });
    const response = await app(createRequest("/page.data", { method: "POST" }));

    expect(response.status).toBe(202);
    expect(response.headers.getSetCookie()).toEqual([setCookie]);
    expect(response.headers.get("Cache-Control")).toBe(privateCache);
  });

  it("keep other cookies beside a renewal, and no CDN caching", async () => {
    setTime("2026-01-01");
    const { cookie } = await signInAda();
    setTime("2026-01-10");
    const app = createApp({
      loader: async ({ context }) => {
        await getUser(context);
        const headers = new Headers({
          "CDN-Cache-Control": "max-age=60",
          "Cloudflare-CDN-Cache-Control": "max-age=60",
          "Surrogate-Control": "max-age=60",
        });
        headers.append("Set-Cookie", "theme=dark");
        headers.append("Set-Cookie", "lang=fr");
        return new Response("ok", { headers });
      },
    });
    const response = await app(createRequest("/resource", { cookie }));
    const names = [...response.headers.keys()];

    expect(response.headers.getSetCookie()).toEqual([
      "theme=dark",
      "lang=fr",
      `${cookie}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`,
    ]);
    expect(names.filter((name) => /cdn|surrogate/u.test(name))).toEqual([]);
  });

  it("are private on a sign-in that never calls getUser()", async () => {
    const { user } = await signInAda();
    const app = createApp({
      action: async ({ request }) => {
        const setCookie = await signIn(request, user.id);
        const headers = { ...publicHeaders, "Set-Cookie": setCookie };
        return new Response("ok", { headers });
      },
    });
    const response = await app(createRequest("/resource", { method: "POST" }));

    expect(response.headers.get("Cache-Control")).toBe(privateCache);
  });
});

describe("cross-site posts", () => {
  beforeEach(resetTables);
  afterEach(restore);

  const host = "ygoma.test";

  it.each<{ name: string; headers: Record<string, string> }>([
    { name: "another site", headers: { "Sec-Fetch-Site": "cross-site" } },
    { name: "a sibling subdomain", headers: { "Sec-Fetch-Site": "same-site" } },
    {
      name: "another site claiming our origin",
      headers: {
        "Sec-Fetch-Site": "cross-site",
        Origin: "http://ygoma.test",
        Host: host,
      },
    },
    {
      name: "another origin",
      headers: { Origin: "https://evil.test", Host: host },
    },
    {
      name: "a sibling origin",
      headers: { Origin: "https://other.ygoma.test", Host: host },
    },
    {
      name: "another port",
      headers: { Origin: "http://ygoma.test:8080", Host: host },
    },
    { name: "an opaque origin", headers: { Origin: "null", Host: host } },
    { name: "no Host", headers: { Origin: "null" } },
  ])("are refused from $name", async ({ headers }) => {
    const action = vi.fn<Handler>(() => "ok");
    const app = createApp({ action });
    const methods = ["POST", "PUT", "PATCH", "DELETE"];
    const requests = methods.map((method) => {
      return app(createRequest("/resource", { method, headers }));
    });
    const responses = await Promise.all(requests);

    expect(responses.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
    expect(action).not.toHaveBeenCalled();
  });

  it.each<{ name: string; headers: Record<string, string> }>([
    { name: "this site", headers: { "Sec-Fetch-Site": "same-origin" } },
    { name: "the address bar", headers: { "Sec-Fetch-Site": "none" } },
    {
      name: "this origin behind a TLS proxy",
      headers: { Origin: "https://ygoma.test", Host: host },
    },
    { name: "a client that is no browser", headers: {} },
  ])("pass from $name", async ({ headers }) => {
    const app = createApp({ action: () => "ok" });
    const request = createRequest("/resource", { method: "POST", headers });
    const response = await app(request);

    expect(await response.text()).toBe("ok");
  });

  it.each([
    { origin: "https://ygoma.test", status: 200 },
    { origin: "http://ygoma.test", status: 403 },
    { origin: "https://ygoma.test:8443", status: 403 },
    { origin: "https://other.ygoma.test", status: 403 },
    { origin: "http://app:3000", status: 403 },
    { origin: "null", status: 403 },
  ])("answer $status to $origin with a public origin", async (post) => {
    runtime.publicOrigin = "https://ygoma.test";
    const app = createApp({ action: () => "ok" });
    const requests = [host, "app:3000"].map((proxiedHost) => {
      const headers = { Origin: post.origin, Host: proxiedHost };
      return app(createRequest("/resource", { method: "POST", headers }));
    });
    const responses = await Promise.all(requests);

    expect(responses.map(({ status }) => status)).toEqual([
      post.status,
      post.status,
    ]);
  });

  it.each(["/page", "/page.data"])(
    "are refused on %s without an Origin",
    async (path) => {
      const action = vi.fn<Handler>(() => "ok");
      const headers = { "Sec-Fetch-Site": "same-site" };
      const request = createRequest(path, { method: "POST", headers });
      const response = await createApp({ action })(request);

      expect(response.status).toBe(403);
      expect(action).not.toHaveBeenCalled();
    },
  );

  it.each([
    { origin: "https://other.ygoma.test", status: 403 },
    { origin: "https://ygoma.test", status: 200 },
  ])("answer $status to a WebSocket from $origin", async (handshake) => {
    const { origin, status } = handshake;
    const headers = { Upgrade: "websocket", Origin: origin, Host: host };
    const app = createApp({ loader: () => "ok" });
    const response = await app(createRequest("/resource", { headers }));

    expect(response.status).toBe(status);
  });

  it.each([
    { origin: "http://ygoma.test", status: 403 },
    { origin: "https://ygoma.test", status: 200 },
  ])(
    "answer $status to a WebSocket from $origin with a public origin",
    async (handshake) => {
      runtime.publicOrigin = "https://ygoma.test";
      const { origin, status } = handshake;
      const headers = { Upgrade: "websocket", Origin: origin, Host: host };
      const app = createApp({ loader: () => "ok" });
      const response = await app(createRequest("/resource", { headers }));

      expect(response.status).toBe(status);
    },
  );

  it("leaves a cross-site link signed in", async () => {
    const { user, cookie } = await signInAda();
    const app = createApp({ loader: readUser });
    const headers = { "Sec-Fetch-Site": "cross-site" };
    const request = createRequest("/resource", { headers, cookie });
    const response = await app(request);

    expect(await response.json()).toEqual({ user });
  });
});
