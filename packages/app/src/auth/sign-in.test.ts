import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtime } from "#runtime";
import { getDb } from "#runtime/db";
import {
  createAuthApp,
  createTestIssuer,
  type TestIssuer,
} from "../../testing/sign-in.ts";
import { createAuth } from "./migrations.server.ts";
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
    expect([...browser.jar.keys()]).toEqual(["session"]);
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
    setOidcEnv();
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
