import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtime } from "#runtime";
import { getDb } from "#runtime/db";
import {
  createAuthApp,
  createTestIssuer,
  type TestIssuer,
} from "../../testing/sign-in.ts";
import { createAuth } from "./migrations.server.ts";
import { getSilentRedirect } from "./silent.server.ts";
import { getAuthDb } from "./users.server.ts";

const origin = "http://ygoma.test";
const { env: runtimeEnv } = runtime;
const realFetch = globalThis.fetch;

// Keeps cookies as a browser would, ignoring their attributes but Max-Age=0.
const createBrowser = (app = createAuthApp()) => {
  const jar = new Map<string, string>();
  const send = async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`);
    if (cookie.length > 0) headers.set("Cookie", cookie.join("; "));
    const response = await app(
      new Request(new URL(url, origin), { ...init, headers }),
    );
    for (const setCookie of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = setCookie.split("; ");
      const [name = "", value = ""] = pair.split("=");
      if (attributes.includes("Max-Age=0")) {
        jar.delete(name);
      } else {
        jar.set(name, value);
      }
    }
    return response;
  };
  const post = (path: string, form: Record<string, string> = {}) => {
    const headers = { "Sec-Fetch-Site": "same-origin" };
    const body = new URLSearchParams(form);
    return send(path, { method: "POST", headers, body });
  };
  const getSignedInUser = async () => {
    const response = await send("/me");
    const { user } = (await response.json()) as {
      user: { name: string | null; email: string | null } | null;
    };
    return user;
  };
  return { jar, send, post, getSignedInUser };
};

type Browser = ReturnType<typeof createBrowser>;

let issuer: TestIssuer;

const setEnv = (env: Record<string, string>) => {
  runtime.env = { ...env };
};

const setOidcEnv = (env: Record<string, string> = {}) => {
  setEnv({
    AUTH_OIDC_CLIENT_ID: issuer.clientId,
    AUTH_OIDC_CLIENT_SECRET: issuer.clientSecret,
    AUTH_OIDC_ISSUER: issuer.issuer,
    ...env,
  });
};

const stubIssuer = (handle = issuer.handle) => {
  vi.stubGlobal(
    "fetch",
    async (input: Request | string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return new URL(request.url).origin === issuer.issuer
        ? handle(request)
        : realFetch(request);
    },
  );
};

const startSignIn = async (browser: Browser, returnTo?: string) => {
  const form: Record<string, string> = {};
  if (returnTo !== undefined) form.returnTo = returnTo;
  const response = await browser.post("/auth/oidc/start", form);
  expect(response.status).toBe(303);
  return response.headers.get("Location") ?? "";
};

const ada = {
  sub: "ada-1",
  name: "Ada",
  email: "ada@example.com",
  email_verified: true,
};

const signInAda = async (browser: Browser, returnTo?: string) => {
  const authorizationUrl = await startSignIn(browser, returnTo);
  return browser.send(issuer.authorize(authorizationUrl, ada));
};

const countUsers = async () => {
  const rows = await getAuthDb().selectFrom("users").select("id").execute();
  return rows.length;
};

const signInError = {
  status: 400,
  isErrorPage: true,
  referrerPolicy: "no-referrer",
  cacheControl: "no-store",
  csp: "default-src 'none'; frame-ancestors 'none'",
};

const readErrorPage = async (response: Response) => {
  return {
    status: response.status,
    isErrorPage: (await response.text()).includes("Sign-in failed"),
    referrerPolicy: response.headers.get("Referrer-Policy"),
    cacheControl: response.headers.get("Cache-Control"),
    csp: response.headers.get("Content-Security-Policy"),
  };
};

const resetTables = async () => {
  await createAuth.down(getDb("default")).catch(() => undefined);
  await createAuth.up(getDb("default"));
};

const setUp = async () => {
  await resetTables();
  issuer = await createTestIssuer();
  setOidcEnv();
  stubIssuer();
  vi.spyOn(console, "error").mockReturnValue();
};

const restore = () => {
  runtime.env = runtimeEnv;
  runtime.publicOrigin = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

describe("a sign-in", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("sends the browser to the provider with PKCE, state and nonce", async () => {
    const browser = createBrowser();
    const response = await browser.post("/auth/oidc/start");
    const url = new URL(response.headers.get("Location") ?? "");
    const params = Object.fromEntries(url.searchParams);

    expect(`${url.origin}${url.pathname}`).toBe(`${issuer.issuer}/authorize`);
    expect(params).toMatchObject({
      client_id: issuer.clientId,
      response_type: "code",
      redirect_uri: `${origin}/auth/oidc/callback`,
      scope: "openid email profile",
      code_challenge_method: "S256",
    });
    for (const name of ["state", "nonce", "code_challenge"]) {
      expect(url.searchParams.get(name)).toMatch(/^[\w-]{43}$/u);
    }
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.getSetCookie().join("\n")).toMatch(
      /^auth-oidc=[\w-]+; Max-Age=600; Path=\/; HttpOnly; SameSite=Lax$/u,
    );
  });

  it("signs the user in and returns to the page", async () => {
    const browser = createBrowser();
    const response = await signInAda(browser, "/players?page=2#top");

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/players?page=2#top");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect([...browser.jar.keys()]).toEqual(["session", "auth_last"]);
    expect(response.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/^auth_out=; Max-Age=0;/u),
    );
    expect(await browser.getSignedInUser()).toMatchObject({
      name: "Ada",
      email: "ada@example.com",
    });
  });

  it("finds the same user on the next sign-in", async () => {
    await signInAda(createBrowser());
    await signInAda(createBrowser());
    const logins = await getAuthDb().selectFrom("logins").selectAll().execute();

    expect(logins).toHaveLength(1);
    expect(logins).toMatchObject([{ provider: "oidc", subject: "ada-1" }]);
  });

  it("uses __Host- cookies outside the dev server", async () => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    setOidcEnv({ AUTH_PASSWORD: "off" });
    runtime.publicOrigin = runtime.name === "node" ? origin : null;
    const browser = createBrowser();
    const response = await browser.post("/auth/oidc/start");

    expect(response.headers.getSetCookie().join("\n")).toMatch(
      /^__Host-auth-oidc=[\w-]+; Max-Age=600; Path=\/; HttpOnly; SameSite=Lax; Secure$/u,
    );
  });

  it("builds the callback from PUBLIC_ORIGIN behind a proxy", async () => {
    runtime.publicOrigin = "https://ygoma.test";
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const { searchParams } = new URL(authorizationUrl);
    const redirectUri = "https://ygoma.test/auth/oidc/callback";
    // The proxy forwards to the server over plain http.
    const callback = new URL(issuer.authorize(authorizationUrl, ada));
    const response = await browser.send(
      `${callback.pathname}${callback.search}`,
    );

    expect(searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(response.status).toBe(303);
  });

  it("ignores the case and trailing slash of the callback path", async () => {
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const callback = new URL(issuer.authorize(authorizationUrl, ada));
    const path = `/Auth/oidc/callback/${callback.search}`;

    expect((await browser.send(path)).status).toBe(303);
  });

  it("keeps an email only when verified, and no overlong name", async () => {
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const claims = { sub: "ada-3", name: "a".repeat(201), email: "a@b.c" };
    await browser.send(issuer.authorize(authorizationUrl, claims));

    expect(await browser.getSignedInUser()).toMatchObject({
      name: null,
      email: null,
    });
  });

  it("sends the secret in the body when the provider takes only that", async () => {
    issuer = await createTestIssuer({ authMethods: ["client_secret_post"] });
    setOidcEnv();
    stubIssuer();
    const response = await signInAda(createBrowser());

    expect(response.status).toBe(303);
  });

  it.each([
    { methods: ["client_secret_basic"], used: "client_secret_basic" },
    {
      methods: ["client_secret_post", "client_secret_basic"],
      used: "client_secret_post",
    },
  ])("authenticates with $used given $methods", async ({ methods, used }) => {
    issuer = await createTestIssuer({ authMethods: methods });
    setOidcEnv();
    stubIssuer();
    await signInAda(createBrowser());

    expect(issuer.usedAuthMethods).toEqual([used]);
  });

  it("shows the email, or nothing, of a user without a name", async () => {
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const claims = {
      sub: "ada-2",
      email: "ada@example.com",
      email_verified: true,
      name: "",
    };
    await browser.send(issuer.authorize(authorizationUrl, claims));

    expect(await browser.getSignedInUser()).toMatchObject({
      name: null,
      email: "ada@example.com",
    });
  });
});

describe("a callback", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("fails without a sign-in in progress", async () => {
    const browser = createBrowser();
    const response = await browser.send("/auth/oidc/callback?code=a&state=b");

    expect(await readErrorPage(response)).toEqual(signInError);
    expect(await countUsers()).toBe(0);
  });

  it("fails when replayed, keeping the session", async () => {
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const callback = issuer.authorize(authorizationUrl, ada);
    await browser.send(callback);
    const replayed = await browser.send(callback);

    expect(await readErrorPage(replayed)).toEqual(signInError);
    expect(replayed.headers.getSetCookie()).toEqual([]);
    expect(await browser.getSignedInUser()).not.toBeNull();
  });

  it("with another state fails, leaving the sign-in in progress", async () => {
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const callback = new URL(issuer.authorize(authorizationUrl, ada));
    const stray = new URL(callback);
    stray.searchParams.set("state", "other");
    const strayResponse = await browser.send(stray.href);

    expect(await readErrorPage(strayResponse)).toEqual(signInError);
    expect(strayResponse.headers.getSetCookie()).toEqual([]);
    expect((await browser.send(callback.href)).status).toBe(303);
  });

  it("of the first of two tabs fails, and the last one signs in", async () => {
    const browser = createBrowser();
    const firstUrl = await startSignIn(browser);
    const lastUrl = await startSignIn(browser);
    const first = await browser.send(issuer.authorize(firstUrl, ada));
    const last = await browser.send(issuer.authorize(lastUrl, ada));

    expect(await readErrorPage(first)).toEqual(signInError);
    expect(last.status).toBe(303);
  });

  it("fails 10 minutes after the start, clearing the sign-in", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01") });
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    vi.setSystemTime(new Date("2026-01-01T00:10:00.000Z"));
    const response = await browser.send(
      issuer.authorize(authorizationUrl, ada),
    );

    expect(await readErrorPage(response)).toEqual(signInError);
    expect(browser.jar.size).toBe(0);
  });

  it.each([
    { name: "a broken cookie", cookie: "garbage" },
    { name: "an empty field", cookie: btoa('{"state":""}') },
  ])("fails with $name", async ({ cookie }) => {
    const browser = createBrowser();
    browser.jar.set("auth-oidc", cookie);
    expect(
      await readErrorPage(await browser.send("/auth/oidc/callback?state=")),
    ).toEqual(signInError);
  });

  it("fails with two sign-in cookies", async () => {
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const cookie = browser.jar.get("auth-oidc") ?? "";
    const callback = new URL(issuer.authorize(authorizationUrl, ada));
    const headers = { Cookie: `auth-oidc=${cookie}; auth-oidc=${cookie}` };
    const response = await createAuthApp()(
      new Request(new URL(callback.pathname + callback.search, origin), {
        headers,
      }),
    );

    expect(await readErrorPage(response)).toEqual(signInError);
  });

  it("fails when the user refuses, clearing the sign-in", async () => {
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const response = await browser.send(issuer.deny(authorizationUrl));

    expect(await readErrorPage(response)).toEqual(signInError);
    expect(browser.jar.size).toBe(0);
  });

  it.each([
    { name: "another key", changes: { isSignedByOtherKey: true } },
    { name: "another audience", changes: { claims: { aud: "other" } } },
    {
      name: "another issuer",
      changes: { claims: { iss: "https://evil.test" } },
    },
    { name: "another nonce", changes: { claims: { nonce: "other" } } },
    { name: "an expiry passed", changes: { claims: { exp: 1 } } },
  ])("fails on an ID token with $name", async ({ changes }) => {
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const callback = issuer.authorize(authorizationUrl, ada, changes);
    const response = await browser.send(callback);

    expect(await readErrorPage(response)).toEqual(signInError);
    expect(browser.jar.size).toBe(0);
    expect(await countUsers()).toBe(0);
  });

  it("fails with a code the provider refuses", async () => {
    const browser = createBrowser();
    const authorizationUrl = await startSignIn(browser);
    const callback = new URL(issuer.authorize(authorizationUrl, ada));
    callback.searchParams.set("code", "forged");

    expect(await readErrorPage(await browser.send(callback.href))).toEqual(
      signInError,
    );
  });
});

describe("the provider's metadata", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("is fetched once for every sign-in", async () => {
    await signInAda(createBrowser());
    await signInAda(createBrowser());
    const discoveries = issuer.requestedPaths.filter((path) => {
      return path === "/.well-known/openid-configuration";
    });

    expect(discoveries).toHaveLength(1);
  });

  it("is not asked again for 10 seconds after a failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01") });
    let isDown = true;
    stubIssuer(async (request) => {
      if (isDown) throw new TypeError("fetch failed");
      return issuer.handle(request);
    });
    const browser = createBrowser();
    expect(await readErrorPage(await browser.post("/auth/oidc/start"))).toEqual(
      signInError,
    );
    isDown = false;
    expect(await readErrorPage(await browser.post("/auth/oidc/start"))).toEqual(
      signInError,
    );
    vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"));

    expect((await browser.post("/auth/oidc/start")).status).toBe(303);
  });
});

describe("the return address", () => {
  beforeEach(setUp);
  afterEach(restore);

  it.each(
    [
      "https://evil.test/",
      "//evil.test/",
      "/\\evil.test/",
      "/\t/evil.test/",
      "javascript:alert(1)",
      "players",
      "",
      "/.//evil.test/",
      "/%2e//evil.test/",
      "/a/..//evil.test/",
      `/${"a".repeat(2000)}`,
    ].map((returnTo) => ({ returnTo, label: returnTo.slice(0, 40) })),
  )("is home for $label", async ({ returnTo }) => {
    const response = await signInAda(createBrowser(), returnTo);
    expect(response.headers.get("Location")).toBe("/");
  });

  it("is home when none is given", async () => {
    const response = await signInAda(createBrowser());
    expect(response.headers.get("Location")).toBe("/");
  });

  it("is kept re-serialised", async () => {
    const response = await signInAda(createBrowser(), "/a b/../c?d=é");
    expect(response.headers.get("Location")).toBe("/c?d=%C3%A9");
  });
});

describe("the auth routes", () => {
  beforeEach(setUp);
  afterEach(restore);

  it.each([
    "/auth/OIDC/start",
    "/auth/google/start",
    "/auth/test/start",
    "/auth/test",
    "/auth/other",
  ])("answer 404 at %s", async (path) => {
    const response = await createBrowser().post(path);
    expect(response.status).toBe(404);
  });

  it.each(["/auth/OIDC/callback", "/auth/test"])(
    "answer 404 to a GET at %s",
    async (path) => {
      const response = await createBrowser().send(path);
      expect(response.status).toBe(404);
    },
  );

  it.each([
    { method: "POST", path: "/auth/oidc/start" },
    { method: "GET", path: "/auth/oidc/callback" },
    { method: "POST", path: "/auth/sign-out" },
    { method: "GET", path: "/auth/test" },
  ])(
    "throw at $method $path without the middleware",
    async ({ method, path }) => {
      const browser = createBrowser(createAuthApp(false));
      const response = await browser.send(path, { method });

      expect(response.status).toBe(500);
      expect(await response.text()).toContain("needs authMiddleware");
    },
  );

  it("refuse a start from another site", async () => {
    const browser = createBrowser();
    const headers = { "Sec-Fetch-Site": "cross-site" };
    const response = await browser.send("/auth/oidc/start", {
      method: "POST",
      headers,
    });

    expect(response.status).toBe(403);
  });
});

describe("the sign-out", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("ends the session and goes home", async () => {
    const browser = createBrowser();
    await signInAda(browser);
    const response = await browser.post("/auth/sign-out");

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/");
    expect(await browser.getSignedInUser()).toBeNull();
  });

  it("makes the next click show the account picker, once", async () => {
    const browser = createBrowser();
    await signInAda(browser);
    const firstUrl = new URL(await startSignIn(browser));
    await browser.post("/auth/sign-out");
    const afterSignOut = await startSignIn(browser);
    await browser.send(issuer.authorize(afterSignOut, ada));
    const nextUrl = new URL(await startSignIn(browser));

    expect(firstUrl.searchParams.has("prompt")).toBe(false);
    expect(new URL(afterSignOut).searchParams.get("prompt")).toBe(
      "select_account",
    );
    expect(nextUrl.searchParams.has("prompt")).toBe(false);
  });

  it("is refused from another site", async () => {
    const browser = createBrowser();
    await signInAda(browser);
    const headers = { "Sec-Fetch-Site": "cross-site" };
    const response = await browser.send("/auth/sign-out", {
      method: "POST",
      headers,
    });

    expect(response.status).toBe(403);
    expect(await browser.getSignedInUser()).not.toBeNull();
  });
});

describe("the test login", () => {
  beforeEach(async () => {
    await setUp();
    setEnv({ ACME_TEST_LOGIN: "enabled" });
  });

  afterEach(restore);

  it("shows a name field, keeping the return address", async () => {
    const response = await createBrowser().send('/auth/test?returnTo=/a"b');
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<input name="name"');
    expect(html).toContain('value="/a%22b"');
  });

  it("signs in as test:<name>", async () => {
    const browser = createBrowser();
    const form = { name: " Yugi ", returnTo: "/players" };
    const response = await browser.post("/auth/test", form);
    const logins = await getAuthDb().selectFrom("logins").selectAll().execute();

    expect(response.headers.get("Location")).toBe("/players");
    expect(await browser.getSignedInUser()).toMatchObject({ name: "Yugi" });
    expect(logins).toMatchObject([{ provider: "test", subject: "Yugi" }]);
  });

  it("refuses a return address on another site", async () => {
    const form = { name: "Yugi", returnTo: "/.//evil.test/" };
    const response = await createBrowser().post("/auth/test", form);

    expect(response.headers.get("Location")).toBe("/");
  });

  it.each(["", "  ", "a".repeat(65)])(
    "refuses the name %.10j",
    async (name) => {
      const browser = createBrowser();
      const response = await browser.post("/auth/test", { name });

      expect(response.status).toBe(400);
      expect(await browser.getSignedInUser()).toBeNull();
    },
  );

  it.each(["/auth/TEST", "/auth/Test"])("is not at %s", async (path) => {
    const response = await createBrowser().post(path, { name: "Yugi" });
    expect(response.status).toBe(404);
  });

  it("is refused from another site", async () => {
    const headers = { "Sec-Fetch-Site": "cross-site" };
    const body = new URLSearchParams({ name: "Yugi" });
    const response = await createBrowser().send("/auth/test", {
      method: "POST",
      headers,
      body,
    });

    expect(response.status).toBe(403);
  });
});

const navigation = {
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
};

const navigate = (browser: Browser, path: string) => {
  return browser.send(path, { headers: navigation });
};

// Signed in once by a click, with that session gone since.
const createReturningBrowser = async () => {
  const browser = createBrowser();
  await signInAda(browser);
  await getAuthDb().deleteFrom("sessions").execute();
  browser.jar.delete("session");
  return browser;
};

const getLocation = (response: Response) => {
  return response.headers.get("Location") ?? "";
};

const isToIssuer = (response: Response) => {
  return getLocation(response).startsWith(`${issuer.issuer}/authorize`);
};

describe("a silent sign-in", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("signs a returning user back in, on the page they opened", async () => {
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me?page=2");
    const { searchParams } = new URL(getLocation(redirect));
    const callback = await browser.send(
      issuer.authorize(getLocation(redirect), ada),
    );

    expect(isToIssuer(redirect)).toBe(true);
    expect(searchParams.get("prompt")).toBe("none");
    expect(searchParams.get("state")).toMatch(/^s\.[\w-]{43}$/u);
    expect(redirect.headers.get("Cache-Control")).toContain("no-store");
    expect(callback.status).toBe(303);
    expect(getLocation(callback)).toBe("/me?page=2");
    expect(await browser.getSignedInUser()).toMatchObject({ name: "Ada" });
  });

  it("never tries for a browser that never signed in", async () => {
    const response = await navigate(createBrowser(), "/me");
    expect(response.status).toBe(200);
  });

  it("never tries for a user signed in", async () => {
    const browser = createBrowser();
    await signInAda(browser);
    expect((await navigate(browser, "/me")).status).toBe(200);
  });

  it("never tries while a session cookie is left, live or not", async () => {
    const browser = createBrowser();
    await signInAda(browser);
    await getAuthDb().deleteFrom("sessions").execute();

    expect((await navigate(browser, "/me")).status).toBe(200);
  });

  it("keeps trying later when our own database fails", async () => {
    const logError = vi.spyOn(console, "error").mockReturnValue();
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    const db = getDb("default");
    await sql`alter table sessions rename to sessions_off`.execute(db);
    let callback: Response;
    try {
      callback = await browser.send(
        issuer.authorize(getLocation(redirect), ada),
      );
    } finally {
      await sql`alter table sessions_off rename to sessions`.execute(db);
    }

    expect(getLocation(callback)).toBe("/me");
    expect(browser.jar.has("auth_last")).toBe(true);
    expect(logError).toHaveBeenCalledOnce();
  });

  it("never tries after a sign-out", async () => {
    const browser = createBrowser();
    await signInAda(browser);
    await browser.post("/auth/sign-out");

    expect(browser.jar.has("auth_last")).toBe(false);
    expect((await navigate(browser, "/me")).status).toBe(200);
  });

  it.each([
    "login_required",
    "consent_required",
    "interaction_required",
    "account_selection_required",
  ])("on %s, opens the page signed out, quietly", async (error) => {
    const logError = vi.spyOn(console, "error").mockReturnValue();
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    const callback = await browser.send(
      issuer.deny(getLocation(redirect), error),
    );

    expect(getLocation(callback)).toBe("/me");
    expect(logError).not.toHaveBeenCalled();
    expect(browser.jar.has("auth_last")).toBe(false);
    expect(await browser.getSignedInUser()).toBeNull();
  });

  it("logs any other error, and still opens the page", async () => {
    const logError = vi.spyOn(console, "error").mockReturnValue();
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    const callback = await browser.send(issuer.deny(getLocation(redirect)));

    expect(getLocation(callback)).toBe("/me");
    expect(logError).toHaveBeenCalledOnce();
  });

  it("does not try again once it failed", async () => {
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    await browser.send(issuer.deny(getLocation(redirect), "login_required"));
    browser.jar.delete("auth_silent");

    expect((await navigate(browser, "/me")).status).toBe(200);
  });

  it("does not loop when the session cookie is dropped", async () => {
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    await browser.send(issuer.authorize(getLocation(redirect), ada));
    browser.jar.delete("session");

    expect((await navigate(browser, "/me")).status).toBe(200);
  });

  it("signs nobody in as another provider user, nor makes one", async () => {
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    const other = { ...ada, sub: "grace-1", name: "Grace" };
    const callback = await browser.send(
      issuer.authorize(getLocation(redirect), other),
    );

    expect(getLocation(callback)).toBe("/me");
    expect(await browser.getSignedInUser()).toBeNull();
    expect(await countUsers()).toBe(1);
    expect(browser.jar.has("auth_last")).toBe(false);
  });

  it("never signs in as another user of this site", async () => {
    await signInAda(createBrowser());
    const grace = { ...ada, sub: "grace-1", name: "Grace" };
    const graceBrowser = createBrowser();
    const start = await graceBrowser.post("/auth/oidc/start");
    await graceBrowser.send(issuer.authorize(getLocation(start), grace));
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    await browser.send(issuer.authorize(getLocation(redirect), grace));

    expect(await browser.getSignedInUser()).toBeNull();
  });

  it("does not sign back in after a sign-out meanwhile", async () => {
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    await browser.post("/auth/sign-out");
    const callback = await browser.send(
      issuer.authorize(getLocation(redirect), ada),
    );

    expect(getLocation(callback)).toBe("/me");
    expect(await browser.getSignedInUser()).toBeNull();
    expect(browser.jar.has("auth_last")).toBe(false);
  });

  it("leaves a click's sign-in meanwhile alone", async () => {
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    await signInAda(browser);
    const session = browser.jar.get("session");
    const callback = await browser.send(
      issuer.authorize(getLocation(redirect), ada),
    );

    expect(getLocation(callback)).toBe("/me");
    expect(browser.jar.get("session")).toBe(session);
    expect(await browser.getSignedInUser()).not.toBeNull();
  });

  it("gives each tab its own attempt", async () => {
    const browser = await createReturningBrowser();
    const first = await navigate(browser, "/me?tab=1");
    browser.jar.delete("auth_silent");
    const last = await navigate(browser, "/me?tab=2");
    const firstCallback = await browser.send(
      issuer.authorize(getLocation(first), ada),
    );
    const lastCallback = await browser.send(
      issuer.authorize(getLocation(last), ada),
    );

    expect(getLocation(firstCallback)).toBe("/me?tab=1");
    expect(getLocation(lastCallback)).toBe("/me?tab=2");
    expect(await browser.getSignedInUser()).not.toBeNull();
  });

  it("opens the page signed out 10 minutes after it started", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01") });
    const browser = await createReturningBrowser();
    const redirect = await navigate(browser, "/me");
    vi.setSystemTime(new Date("2026-01-01T00:10:00.000Z"));
    const callback = await browser.send(
      issuer.authorize(getLocation(redirect), ada),
    );

    expect(getLocation(callback)).toBe("/me");
    expect(await browser.getSignedInUser()).toBeNull();
    expect(browser.jar.has("auth_last")).toBe(true);
  });

  it("goes home, touching nothing, on a callback it never started", async () => {
    const browser = await createReturningBrowser();
    const state = `s.${"a".repeat(43)}`;
    const response = await browser.send(
      `/auth/oidc/callback?code=x&state=${state}`,
    );

    expect(getLocation(response)).toBe("/");
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("renders the page when the provider is down", async () => {
    const browser = await createReturningBrowser();
    // A fresh env drops the provider's metadata cached by the first sign-in.
    setOidcEnv();
    stubIssuer(() => Promise.reject(new TypeError("fetch failed")));

    expect((await navigate(browser, "/me")).status).toBe(200);
  });

  it("works for a provider named last", async () => {
    setEnv({
      AUTH_LAST_CLIENT_ID: issuer.clientId,
      AUTH_LAST_CLIENT_SECRET: issuer.clientSecret,
      AUTH_LAST_ISSUER: issuer.issuer,
    });
    const browser = createBrowser();
    const start = await browser.post("/auth/last/start");
    await browser.send(issuer.authorize(getLocation(start), ada));
    await getAuthDb().deleteFrom("sessions").execute();
    browser.jar.delete("session");
    const redirect = await navigate(browser, "/me");
    await browser.send(issuer.authorize(getLocation(redirect), ada));

    expect(await browser.getSignedInUser()).toMatchObject({ name: "Ada" });
  });
});

describe("the silent sign-in check", () => {
  beforeEach(setUp);
  afterEach(restore);

  const check = (path: string, headers: Record<string, string>) => {
    const cookie = "auth_last=oidc.some-user";
    const request = new Request(new URL(path, origin), {
      headers: { ...headers, Cookie: cookie },
    });
    return getSilentRedirect(request);
  };

  it("redirects a page navigation", async () => {
    expect(await check("/players", navigation)).not.toBeNull();
  });

  it.each<{ name: string; path: string; headers: Record<string, string> }>([
    { name: "no Sec-Fetch headers", path: "/players", headers: {} },
    {
      name: "an iframe",
      path: "/players",
      headers: { ...navigation, "Sec-Fetch-Dest": "iframe" },
    },
    {
      name: "a fetch",
      path: "/players",
      headers: { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" },
    },
    {
      name: "a prefetch",
      path: "/players",
      headers: { ...navigation, "Sec-Purpose": "prefetch" },
    },
    { name: "an auth route", path: "/Auth/test", headers: navigation },
    { name: "the health check", path: "/_health/", headers: navigation },
    {
      name: "a path the sanitiser changes",
      path: "/a/..//evil.test",
      headers: navigation,
    },
    {
      name: "a path over 500",
      path: `/${"a".repeat(500)}`,
      headers: navigation,
    },
    {
      name: "three attempts in flight",
      path: "/players",
      headers: {
        ...navigation,
        Cookie: ["a", "b", "c"].map((id) => `auth-oidc.${id}=x`).join("; "),
      },
    },
    {
      name: "the cooldown",
      path: "/players",
      headers: { ...navigation, Cookie: "auth_silent=1" },
    },
  ])("skips $name", async ({ path, headers }) => {
    const cookie = [headers.Cookie, "auth_last=oidc.some-user"]
      .filter(Boolean)
      .join("; ");
    const request = new Request(new URL(path, origin), {
      headers: { ...headers, Cookie: cookie },
    });

    expect(await getSilentRedirect(request)).toBeNull();
  });

  it("skips a provider no longer configured", async () => {
    setEnv({});
    expect(await check("/players", navigation)).toBeNull();
  });
});
