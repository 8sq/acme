import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtime } from "#runtime";
import { passwordCost } from "#runtime/password";
import { createAuthApp } from "../../testing/sign-in.ts";
import { type Browser, createBrowser, origin } from "../../testing/browser.ts";
import { migrate } from "../db/migrate.server.ts";
import { createAuth, createPasswordAccounts } from "./migrations.server.ts";
import { signIn } from "./sessions.server.ts";
import { findOrCreateUser, getAuthDb } from "./users.server.ts";

const { env: runtimeEnv } = runtime;
const runtimeCost = { ...passwordCost };
const password = "correct horse battery";
const ada = {
  username: "Ada",
  email: "Ada@Example.com",
  password,
  confirmation: password,
};
let breachedPasswords: string[] = [];

const migrations = {
  default: {
    "00_0001_create_auth": createAuth,
    "00_0002_create_password_accounts": createPasswordAccounts,
  },
};

const createPepper = () => {
  return randomBytes(32).toString("base64url");
};

const getSha1 = (text: string) => {
  return createHash("sha1").update(text).digest("hex").toUpperCase();
};

// Have I Been Pwned's range API, with a padding line; nothing else answers.
const answerFetch = (input: Request | string | URL) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const prefix = url.pathname.replace("/range/", "");
  if (url.origin !== "https://api.pwnedpasswords.com") {
    return Promise.reject(new Error(`unexpected fetch of ${url.href}`));
  }

  const lines = breachedPasswords
    .map((breached) => getSha1(breached))
    .filter((hash) => hash.startsWith(prefix))
    .map((hash) => `${hash.slice(5)}:3`);
  const body = [...lines, `${"0".repeat(35)}:0`].join("\r\n");
  return Promise.resolve(new Response(body));
};

const setUp = async () => {
  await getAuthDb().schema.dropTable("migration_lock").ifExists().execute();
  await migrate(migrations, ["none", "--db", "default"]);
  await migrate(migrations, ["00", "--db", "default"]);
  runtime.env = {};
  breachedPasswords = [];
  // Cheap hashes: the cost is tested on its own.
  Object.assign(passwordCost, {
    log2N: 10,
    parallelization: 1,
    maxLog2N: 12,
    maxWork: 2 ** 12,
  });
  vi.stubGlobal("fetch", vi.fn(answerFetch));
  vi.spyOn(console, "error").mockReturnValue();
};

const restore = () => {
  runtime.env = runtimeEnv;
  Object.assign(passwordCost, runtimeCost);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

const signUp = (browser: Browser, changes: Record<string, string> = {}) => {
  return browser.post("/auth/sign-up", { ...ada, ...changes });
};

const signInAs = (
  browser: Browser,
  identifier: string,
  form: Record<string, string> = {},
) => {
  return browser.post("/auth/sign-in", { identifier, password, ...form });
};

const createAda = async () => {
  const response = await signUp(createBrowser());
  expect(response.status).toBe(303);
};

const getStoredHash = async () => {
  const row = await getAuthDb()
    .selectFrom("password_accounts")
    .select("password_hash")
    .executeTakeFirstOrThrow();
  return row.password_hash;
};

const countAccounts = async () => {
  const rows = await getAuthDb()
    .selectFrom("password_accounts")
    .select("user_id")
    .execute();
  return rows.length;
};

const hasClearedLastLogin = (response: Response) => {
  return response.headers.getSetCookie().some((cookie) => {
    return cookie.startsWith("auth_last=; Max-Age=0;");
  });
};

describe("the sign-up", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("shows a form that posts only to this site", async () => {
    const response = await createBrowser().send('/auth/sign-up?returnTo=/a"b');
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('name="email" type="email" autocomplete="email"');
    expect(html).toContain('value="/a%22b"');
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "form-action 'self'",
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  });

  it("creates the account and signs in, lowercased", async () => {
    const browser = createBrowser();
    const response = await signUp(browser, { returnTo: "/players" });
    const account = await getAuthDb()
      .selectFrom("password_accounts")
      .select(["username", "email"])
      .executeTakeFirst();

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/players");
    expect(hasClearedLastLogin(response)).toBe(true);
    expect(await browser.getSignedInUser()).toMatchObject({
      name: "ada",
      email: null,
    });
    expect(account).toEqual({ username: "ada", email: "ada@example.com" });
  });

  it.each([
    { changes: { email: "other@example.com" }, error: "username is taken" },
    { changes: { username: "other" }, error: "already uses that email" },
  ])("refuses a taken field: $error", async ({ changes, error }) => {
    await createAda();
    const response = await signUp(createBrowser(), {
      username: "ADA",
      email: "ada@EXAMPLE.com",
      ...changes,
    });
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain(error);
    expect(html).not.toContain(password);
    expect(await countAccounts()).toBe(1);
  });

  it.each<Record<string, string>>([
    { username: "ab" },
    { username: "a".repeat(33) },
    { username: "-ada" },
    { username: "a@da" },
    { username: "ad a" },
    { email: "ada" },
    { email: "a@b@example.com" },
    { email: "@example.com" },
    { email: "ada@" },
    { email: "ada@example.com\r\nBcc: eve@example.com" },
    { email: "ad a@example.com" },
    { email: `${"a".repeat(243)}@example.com` },
    { password: "short", confirmation: "short" },
    { password: "a".repeat(257), confirmation: "a".repeat(257) },
    { confirmation: `${password}!` },
    { password: "ADA_long", confirmation: "ADA_long", username: "ada_long" },
    { password: "ADA@EXAMPLE.COM", confirmation: "ADA@EXAMPLE.COM" },
  ])("refuses %j", async (changes) => {
    const response = await signUp(createBrowser(), changes);

    expect(response.status).toBe(400);
    expect(await countAccounts()).toBe(0);
  });

  it.each([
    { name: "8 code points after NFC", value: "e\u0301".repeat(8) },
    { name: "256 four-byte characters", value: "\u{1F600}".repeat(256) },
  ])("accepts a password of $name", async ({ value }) => {
    const response = await signUp(createBrowser(), {
      password: value,
      confirmation: value,
    });
    expect(response.status).toBe(303);
  });

  it("refuses a breached password, sending 5 hex digits of its SHA-1", async () => {
    breachedPasswords = [password];
    const response = await signUp(createBrowser());

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("known data breaches");
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      `https://api.pwnedpasswords.com/range/${getSha1(password).slice(0, 5)}`,
      expect.objectContaining({
        headers: {
          "Add-Padding": "true",
          "User-Agent": "password-breach-check",
        },
      }),
    );
  });

  it("skips the breach check when it is off", async () => {
    runtime.env = { AUTH_PASSWORD_BREACH_CHECK: "off" };
    breachedPasswords = [password];

    expect((await signUp(createBrowser())).status).toBe(303);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("is gone when sign-up is off, leaving the sign-in", async () => {
    await createAda();
    runtime.env = { AUTH_PASSWORD_SIGN_UP: "off" };
    const browser = createBrowser();
    const page = await browser.send("/auth/sign-in");

    expect((await browser.send("/auth/sign-up")).status).toBe(404);
    expect((await signUp(browser, { username: "bob" })).status).toBe(404);
    expect(await page.text()).not.toContain("/auth/sign-up");
    expect((await signInAs(browser, "ada")).status).toBe(303);
  });
});

describe("the password sign-in", () => {
  beforeEach(setUp);
  afterEach(restore);

  it.each(["ada", "ADA", " Ada@Example.COM "])(
    "signs in by %j",
    async (identifier) => {
      await createAda();
      const browser = createBrowser();
      const response = await signInAs(browser, identifier, {
        returnTo: "/players",
      });

      expect(response.headers.get("Location")).toBe("/players");
      expect(hasClearedLastLogin(response)).toBe(true);
      expect(await browser.getSignedInUser()).toMatchObject({ name: "ada" });
    },
  );

  it("links to the sign-up, keeping the return address", async () => {
    const response = await createBrowser().send(
      "/auth/sign-in?returnTo=/a?b=1%26c",
    );
    expect(await response.text()).toContain(
      'href="/auth/sign-up?returnTo=%2Fa%3Fb%3D1%26c"',
    );
  });

  it("refuses a return address on another site", async () => {
    await createAda();
    const response = await signInAs(createBrowser(), "ada", {
      returnTo: "/.//evil.test/",
    });
    expect(response.headers.get("Location")).toBe("/");
  });

  it("answers a wrong password and an unknown user alike", async () => {
    await createAda();
    const answers = await Promise.all(
      ["ada", "bob", "bob@example.com", "-"].map(async (identifier) => {
        const response = await signInAs(createBrowser(), identifier, {
          password: "wrong password",
        });
        const html = await response.text();
        const value = `value="${identifier}"`;
        return { status: response.status, html: html.replace(value, "") };
      }),
    );

    expect(answers[0]?.status).toBe(400);
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(
      1,
    );
  });

  it("ends the session the browser carried", async () => {
    await createAda();
    const browser = createBrowser();
    await signInAs(browser, "ada");
    const before = browser.jar.get("session");
    await signInAs(browser, "ada");
    browser.jar.set("session", before ?? "");

    expect(await browser.getSignedInUser()).toBeNull();
  });

  it("refuses a hash too costly to check, like a wrong password", async () => {
    await createAda();
    Object.assign(passwordCost, { log2N: 9, maxLog2N: 9, maxWork: 2 ** 9 });
    const browser = createBrowser();

    expect((await signInAs(browser, "ada")).status).toBe(400);
    expect(await browser.getSignedInUser()).toBeNull();
  });

  it("rehashes to more CPU at the same memory", async () => {
    await createAda();
    Object.assign(passwordCost, { parallelization: 3 });
    const response = await signInAs(createBrowser(), "ada");

    expect(response.status).toBe(303);
    expect(await getStoredHash()).toMatch(/^scrypt\$n=10,r=8,p=3,/u);
  });

  it("keeps a hash with more memory at the same CPU", async () => {
    await createAda();
    const before = await getStoredHash();
    Object.assign(passwordCost, { log2N: 9, parallelization: 2 });

    expect((await signInAs(createBrowser(), "ada")).status).toBe(303);
    expect(await getStoredHash()).toBe(before);
  });

  it("rehashes one with less memory at the same CPU", async () => {
    Object.assign(passwordCost, { log2N: 9, parallelization: 2 });
    await createAda();
    Object.assign(passwordCost, { log2N: 10, parallelization: 1 });

    expect((await signInAs(createBrowser(), "ada")).status).toBe(303);
    expect(await getStoredHash()).toMatch(/^scrypt\$n=10,r=8,p=1,/u);
  });

  it("rehashes to a stronger cost", async () => {
    await createAda();
    Object.assign(passwordCost, { log2N: 11 });
    const response = await signInAs(createBrowser(), "ada");

    expect(response.status).toBe(303);
    expect(await getStoredHash()).toMatch(/^scrypt\$n=11,/u);
    expect((await signInAs(createBrowser(), "ada")).status).toBe(303);
  });

  it("moves a hash to the new pepper after a rotation", async () => {
    const oldPepper = createPepper();
    runtime.env = { AUTH_PASSWORD_PEPPER: oldPepper };
    await createAda();
    const before = await getStoredHash();
    const newPepper = createPepper();
    runtime.env = {
      AUTH_PASSWORD_PEPPER: newPepper,
      AUTH_PASSWORD_PEPPER_PREVIOUS: oldPepper,
    };

    expect((await signInAs(createBrowser(), "ada")).status).toBe(303);
    expect((await getStoredHash()).split("$")[1]).not.toBe(
      before.split("$")[1],
    );
    runtime.env = { AUTH_PASSWORD_PEPPER: newPepper };
    expect((await signInAs(createBrowser(), "ada")).status).toBe(303);
  });
});

const changePassword = (
  browser: Browser,
  changes: Record<string, string> = {},
) => {
  const next = "a new horse battery";
  const form = { current: password, password: next, confirmation: next };
  return browser.post("/auth/password", { ...form, ...changes });
};

describe("the password change", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("ends the other sessions and keeps this one", async () => {
    await createAda();
    const [browser, other] = [createBrowser(), createBrowser()];
    await signInAs(browser, "ada");
    await signInAs(other, "ada");
    const response = await changePassword(browser);

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/");
    expect(await browser.getSignedInUser()).toMatchObject({ name: "ada" });
    expect(await other.getSignedInUser()).toBeNull();
    expect((await signInAs(createBrowser(), "ada")).status).toBe(400);
    expect(
      (
        await signInAs(createBrowser(), "ada", {
          password: "a new horse battery",
        })
      ).status,
    ).toBe(303);
  });

  it.each<{ changes: Record<string, string>; error: string }>([
    {
      changes: { current: "wrong password" },
      error: "current password is wrong",
    },
    { changes: { confirmation: "other" }, error: "two passwords differ" },
    { changes: { password: "ada", confirmation: "ada" }, error: "8 to 256" },
    {
      changes: { password: "ADA@example.com", confirmation: "ADA@example.com" },
      error: "cannot be your username or email",
    },
  ])("refuses it when $error", async ({ changes, error }) => {
    await createAda();
    const browser = createBrowser();
    await signInAs(browser, "ada");
    const before = await getStoredHash();
    const response = await changePassword(browser, changes);

    expect(response.status).toBe(400);
    expect(await response.text()).toContain(error);
    expect(await getStoredHash()).toBe(before);
  });

  it("refuses a breached new password", async () => {
    await createAda();
    const browser = createBrowser();
    await signInAs(browser, "ada");
    breachedPasswords = ["a new horse battery"];

    expect((await changePassword(browser)).status).toBe(400);
  });

  it("takes three passwords of 256 four-byte characters", async () => {
    const longest = "\u{1F600}".repeat(256);
    await createAda();
    const browser = createBrowser();
    await signInAs(browser, "ada");
    await changePassword(browser, { password: longest, confirmation: longest });
    const response = await changePassword(browser, {
      current: longest,
      password: `${longest.slice(2)}!`,
      confirmation: `${longest.slice(2)}!`,
    });

    expect(response.status).toBe(303);
  });

  it("signs out to the sign-in when another change won", async () => {
    await createAda();
    const browser = createBrowser();
    await signInAs(browser, "ada");
    // The breach check runs between reading the account and writing it.
    vi.mocked(fetch).mockImplementationOnce(async (input) => {
      await getAuthDb()
        .updateTable("password_accounts")
        .set({ generation: 2 })
        .execute();
      return answerFetch(input);
    });
    const response = await changePassword(browser);

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/auth/sign-in");
    expect(browser.jar.has("session")).toBe(false);
  });

  it("is not there when signed out", async () => {
    const browser = createBrowser();
    expect((await browser.send("/auth/password")).status).toBe(404);
    expect((await changePassword(browser)).status).toBe(404);
  });

  it("is not there for a user without a password", async () => {
    const user = await findOrCreateUser({
      provider: "oidc",
      subject: "ada-1",
      name: "Ada",
    });
    const cookie = await signIn(new Request(origin), user.id);
    const browser = createBrowser();
    browser.jar.set("session", cookie.split(";")[0]?.split("=")[1] ?? "");

    expect(await browser.getSignedInUser()).toMatchObject({ name: "Ada" });
    expect((await browser.send("/auth/password")).status).toBe(404);
    expect((await changePassword(browser)).status).toBe(404);
  });
});

describe("the password routes", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("are gone without a pepper outside the dev server", async () => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    const browser = createBrowser();
    for (const path of ["/auth/sign-in", "/auth/sign-up", "/auth/password"]) {
      // oxlint-disable-next-line no-await-in-loop -- one browser, in order
      expect((await browser.send(path)).status).toBe(404);
    }
  });

  it.each([
    "/auth/Sign-In",
    "/auth/sign-in/",
    "/auth/SIGN-UP",
    "/auth/Password",
  ])("answer 404 at %s", async (path) => {
    const browser = createBrowser();
    expect((await browser.send(path)).status).toBe(404);
    expect((await browser.post(path, ada)).status).toBe(404);
  });

  it.each(["/auth/sign-in", "/auth/sign-up", "/auth/password"])(
    "refuse a post to %s from another site",
    async (path) => {
      const body = new URLSearchParams(ada);
      const headers = { "Sec-Fetch-Site": "cross-site" };
      const browser = createBrowser();
      const response = await browser.send(path, {
        method: "POST",
        headers,
        body,
      });

      expect(response.status).toBe(403);
      expect(await countAccounts()).toBe(0);
    },
  );

  it.each(["/auth/sign-in", "/auth/sign-up", "/auth/password"])(
    "throw at %s without the middleware",
    async (path) => {
      const response = await createBrowser(createAuthApp(false)).send(path);
      expect(response.status).toBe(500);
    },
  );

  it.each([
    { name: "declared", headers: { "Content-Length": `${17 * 1024}` } },
    { name: "streamed", headers: {} },
  ])("refuse a $name body over 16 KB", async ({ name, headers }) => {
    const body = new URLSearchParams({
      ...ada,
      username: "a".repeat(17 * 1024),
    });
    const response = await createBrowser().send("/auth/sign-up", {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/x-www-form-urlencoded",
        "Sec-Fetch-Site": "same-origin",
      },
      body:
        name === "declared" ? body.toString().slice(0, 100) : body.toString(),
    });

    expect(response.status).toBe(413);
    expect(await countAccounts()).toBe(0);
  });

  it.each(["/auth/sign-in", "/auth/sign-up", "/auth/password"])(
    "refuse a body over 16 KB at %s",
    async (path) => {
      await createAda();
      const browser = createBrowser();
      await signInAs(browser, "ada");
      const response = await browser.post(path, {
        ...ada,
        current: password,
        username: "a".repeat(17 * 1024),
      });

      expect(response.status).toBe(413);
      expect(await browser.getSignedInUser()).toMatchObject({ name: "ada" });
    },
  );

  it.each(["/auth/sign-in", "/auth/sign-up"])(
    "read a JSON post at %s as an empty form",
    async (path) => {
      const response = await createBrowser().send(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify(ada),
      });

      expect(response.status).toBe(400);
      expect(await countAccounts()).toBe(0);
    },
  );

  it.each(["/auth/sign-in.data", "/auth/sign-up.data", "/auth/password.data"])(
    "answer 404 at %s",
    async (path) => {
      const browser = createBrowser();
      expect((await browser.send(path)).status).toBe(404);
      expect((await browser.post(path, ada)).status).toBe(404);
      expect(await countAccounts()).toBe(0);
    },
  );
});
