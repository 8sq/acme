import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtime } from "#runtime";
import { passwordCost, scrypt } from "#runtime/password";
import { type Browser, createBrowser } from "../../testing/browser.ts";
import { migrate } from "../db/migrate.server.ts";
import { createAuth, createPasswordAccounts } from "./migrations.server.ts";
import { getAuthDb } from "./users.server.ts";

// Counts the hashes, to show a refused sign-in runs none.
vi.mock("#runtime/password", async (importOriginal) => {
  const original = await importOriginal<typeof import("#runtime/password")>();
  return { ...original, scrypt: vi.fn(original.scrypt) };
});

const { env: runtimeEnv } = runtime;
const runtimeCost = { ...passwordCost };
const password = "correct horse battery";
const ada = { username: "ada", email: "ada@example.com" };
const migrations = {
  default: {
    "00_0001_create_auth": createAuth,
    "00_0002_create_password_accounts": createPasswordAccounts,
  },
};

const createPepper = () => {
  return randomBytes(32).toString("base64url");
};

const setUp = async () => {
  await getAuthDb().schema.dropTable("migration_lock").ifExists().execute();
  await migrate(migrations, ["none", "--db", "default"]);
  await migrate(migrations, ["00", "--db", "default"]);
  runtime.env = { AUTH_PASSWORD_PEPPER: createPepper() };
  Object.assign(passwordCost, {
    log2N: 10,
    parallelization: 1,
    maxLog2N: 12,
    maxWork: 2 ** 12,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("offline"))),
  );
  vi.spyOn(console, "error").mockReturnValue();
};

const restore = () => {
  runtime.env = runtimeEnv;
  Object.assign(passwordCost, runtimeCost);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(scrypt).mockClear();
};

const signUp = (browser: Browser, account = ada) => {
  const form = { ...account, password, confirmation: password };
  return browser.post("/auth/sign-up", form);
};

const signIn = (browser: Browser, identifier: string, typed = password) => {
  const form = { identifier, password: typed };
  return browser.post("/auth/sign-in", form);
};

// Each from its own address, so only the account's budgets count.
let addressCount = 0;
const createStranger = () => {
  addressCount += 1;
  return createBrowser(undefined, `203.0.113.${addressCount}`);
};

const guess = async (identifier: string, count: number) => {
  const statuses: number[] = [];
  for (let index = 0; index < count; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- counted in order
    const response = await signIn(createStranger(), identifier, "wrong guess");
    statuses.push(response.status);
  }
  return statuses;
};

const findDeviceCookie = (response: Response) => {
  const prefix = "auth_device=";
  const cookie = response.headers.getSetCookie().find((setCookie) => {
    return setCookie.startsWith(prefix);
  });
  return cookie?.split(";")[0]?.slice(prefix.length) ?? null;
};

// The owner, signed up and out, holding the device cookie the sign-up set.
const createOwner = async () => {
  const browser = createBrowser(undefined, "192.0.2.1");
  expect((await signUp(browser)).status).toBe(303);
  browser.jar.delete("session");
  return browser;
};

// The last character of a 43-character base64url part holds 2 spare bits.
const changeFirst = (cookie: string) => {
  return `${cookie.startsWith("A") ? "B" : "A"}${cookie.slice(1)}`;
};

const changeLast = (cookie: string) => {
  return `${cookie.slice(0, -1)}${cookie.endsWith("A") ? "B" : "A"}`;
};

const switchLastBits = (cookie: string, partIndex: number) => {
  const parts = cookie.split(".");
  const part = parts[partIndex] ?? "";
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(part.at(-1) ?? "A");
  parts[partIndex] = `${part.slice(0, -1)}${alphabet[last + 1] ?? "A"}`;
  return parts.join(".");
};

describe("the sign-in limits", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("refuse a sixth guess at one account, whatever the address", async () => {
    await createOwner();
    vi.mocked(scrypt).mockClear();
    const statuses = await guess("ada", 6);
    const refused = await signIn(createStranger(), "ada", password);

    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(scrypt).toHaveBeenCalledTimes(5);
  });

  it("answer an unknown account just as a known one", async () => {
    await createOwner();
    const known = await guess("ada", 6);
    const unknown = await guess("grace", 6);
    const pages = await Promise.all([
      signIn(createStranger(), "ada").then((response) => response.text()),
      signIn(createStranger(), "grace").then((response) => response.text()),
    ]);

    expect(unknown).toEqual(known);
    expect(pages[0]).toBe(pages[1]);
  });

  it("count a username and its spellings as one identifier", async () => {
    await createOwner();
    const statuses = [
      ...(await guess("ada", 2)),
      ...(await guess("ADA", 2)),
      ...(await guess(" Ada ", 2)),
    ];

    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });

  it("keep the username and the email apart", async () => {
    await createOwner();
    await guess("ada", 5);

    expect(await guess("ada@example.com", 1)).toEqual([400]);
  });

  it("count an identifier that cannot exist by what was typed", async () => {
    const statuses = [...(await guess("!!", 5)), ...(await guess("!!", 1))];

    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    expect(await guess("??", 1)).toEqual([400]);
  });

  it("refuse an address past 30 posts before reading them", async () => {
    vi.mocked(scrypt).mockClear();
    const browser = createBrowser(undefined, "198.51.100.30");
    const statuses: number[] = [];
    for (let index = 0; index < 31; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- counted in order
      const response = await signIn(browser, `user${index}`);
      statuses.push(response.status);
    }

    expect(statuses.slice(0, 30).every((status) => status === 400)).toBe(true);
    expect(statuses[30]).toBe(429);
    expect(scrypt).toHaveBeenCalledTimes(30);
  });

  it("let a known device sign in while others guess", async () => {
    const owner = await createOwner();
    const device = owner.jar.get("auth_device");
    await guess("ada", 6);
    const response = await signIn(owner, "ada");

    expect(response.status).toBe(303);
    expect(findDeviceCookie(response)).not.toBeNull();
    expect(findDeviceCookie(response)).not.toBe(device);
  });

  it("give a known device its own five guesses", async () => {
    const owner = await createOwner();
    const statuses: number[] = [];
    for (let index = 0; index < 6; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- counted in order
      const response = await signIn(owner, "ada", "wrong guess");
      statuses.push(response.status);
    }

    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    expect(await guess("ada", 1)).toEqual([400]);
    expect(owner.jar.has("auth_device")).toBe(true);
  });

  it("never take a device cookie for another account", async () => {
    const owner = await createOwner();
    const grace = { username: "grace", email: "grace@example.com" };
    await signUp(createBrowser(undefined, "192.0.2.2"), grace);
    await guess("grace", 5);

    expect((await signIn(owner, "grace")).status).toBe(429);
  });

  it("count an unknown account by identifier, device cookie or not", async () => {
    const owner = await createOwner();
    await guess("grace", 5);

    expect((await signIn(owner, "grace")).status).toBe(429);
  });

  it.each([
    ["a changed id", changeFirst],
    ["a changed mac", changeLast],
    ["a non-canonical id", (cookie: string) => switchLastBits(cookie, 0)],
    ["a non-canonical mac", (cookie: string) => switchLastBits(cookie, 1)],
    ["no mac", (cookie: string) => cookie.split(".")[0] ?? ""],
    ["an extra part", (cookie: string) => `${cookie}.x`],
  ])("ignore a cookie with %s", async (_name, change) => {
    const owner = await createOwner();
    const cookie = owner.jar.get("auth_device") ?? "";
    owner.jar.set("auth_device", change(cookie));
    await guess("ada", 5);

    expect((await signIn(owner, "ada")).status).toBe(429);
  });

  it("ignore two device cookies", async () => {
    const owner = await createOwner();
    const cookie = owner.jar.get("auth_device") ?? "";
    owner.jar.set("auth_device", `${cookie}; auth_device=${cookie}`);
    await guess("ada", 5);

    expect((await signIn(owner, "ada")).status).toBe(429);
  });

  it("forget other devices once the password changes", async () => {
    const owner = await createOwner();
    const other = createBrowser(undefined, "192.0.2.3");
    other.jar.set("auth_device", owner.jar.get("auth_device") ?? "");
    expect((await signIn(owner, "ada")).status).toBe(303);
    const newPassword = "another long password";
    const form = {
      current: password,
      password: newPassword,
      confirmation: newPassword,
    };
    const changed = await owner.post("/auth/password", form);
    await guess("ada", 5);

    expect(changed.status).toBe(303);
    expect(findDeviceCookie(changed)).not.toBeNull();
    expect((await signIn(other, "ada", newPassword)).status).toBe(429);
    owner.jar.delete("session");
    expect((await signIn(owner, "ada", newPassword)).status).toBe(303);
  });

  it("keep devices known across a pepper rotation", async () => {
    const owner = await createOwner();
    const pepper = runtime.env.AUTH_PASSWORD_PEPPER as string;
    runtime.env = {
      AUTH_PASSWORD_PEPPER: createPepper(),
      AUTH_PASSWORD_PEPPER_PREVIOUS: pepper,
    };
    await guess("ada", 6);

    expect((await signIn(owner, "ada")).status).toBe(303);
  });

  it("keep the device cookie on a sign-out", async () => {
    const owner = await createOwner();
    await signIn(owner, "ada");
    const response = await owner.post("/auth/sign-out");

    expect(findDeviceCookie(response)).toBeNull();
    expect(owner.jar.has("auth_device")).toBe(true);
  });

  it("set no device cookie on a failure or a refusal", async () => {
    const browser = createStranger();
    const failed = await signIn(browser, "ada", "wrong guess");
    await guess("ada", 5);
    const refused = await signIn(browser, "ada");

    expect(refused.status).toBe(429);
    expect(
      [failed, refused].map((response) => findDeviceCookie(response)),
    ).toEqual([null, null]);
  });
});

const wrongChange = { current: "wrong", password: "x", confirmation: "y" };

const postEach = async (
  browser: Browser,
  path: string,
  count: number,
  form: Record<string, string> = {},
) => {
  const statuses: number[] = [];
  for (let index = 0; index < count; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- counted in order
    statuses.push((await browser.post(path, form)).status);
  }
  return statuses;
};

describe("the other password limits", () => {
  beforeEach(setUp);
  afterEach(restore);

  it("refuse an eleventh sign-up from one address, failed ones too", async () => {
    const browser = createBrowser(undefined, "198.51.100.40");
    const statuses: number[] = [];
    for (let index = 0; index < 11; index += 1) {
      const account = { username: "ada", email: `ada${index}@example.com` };
      // oxlint-disable-next-line no-await-in-loop -- counted in order
      statuses.push((await signUp(browser, account)).status);
    }

    expect(statuses[0]).toBe(303);
    expect(statuses.slice(1, 10).every((status) => status === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("refuse a sixth password change from one session, not another", async () => {
    const owner = await createOwner();
    const other = createBrowser(undefined, "192.0.2.4");
    await signIn(owner, "ada");
    await signIn(other, "ada");
    const statuses = await postEach(owner, "/auth/password", 6, wrongChange);
    const elsewhere = await other.post("/auth/password", wrongChange);

    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    expect(elsewhere.status).toBe(400);
  });

  it("let an owner sign out and change it while a stolen session floods", async () => {
    const owner = await createOwner();
    await signIn(owner, "ada");
    const thief = createStranger();
    thief.jar.set("session", owner.jar.get("session") ?? "");
    await postEach(thief, "/auth/password", 6, wrongChange);
    const flood = await postEach(thief, "/auth/oidc/start", 61);
    const blocked = await owner.post("/auth/password", wrongChange);
    const signedOut = await owner.post("/auth/sign-out");
    const signedIn = await signIn(owner, "ada");
    const newPassword = "another long password";
    const changed = await owner.post("/auth/password", {
      current: password,
      password: newPassword,
      confirmation: newPassword,
    });
    const ended = await thief.post("/auth/password", wrongChange);

    expect(flood.at(-1)).toBe(429);
    expect(blocked.status).toBe(429);
    expect(signedOut.status).toBe(303);
    expect(signedIn.status).toBe(303);
    expect(changed.status).toBe(303);
    expect(ended.status).toBe(404);
  });

  it("never refuse to end a session, whatever its address sent", async () => {
    const owner = await createOwner();
    await signIn(owner, "ada");
    const neighbor = createBrowser(undefined, "192.0.2.1");
    const flood = await postEach(neighbor, "/auth/sign-out", 61);
    neighbor.jar.set("session", owner.jar.get("session") ?? "");
    const signedOut = await owner.post("/auth/sign-out");
    const copied = await neighbor.post("/auth/password", wrongChange);

    expect(flood.at(-1)).toBe(429);
    expect(signedOut.status).toBe(303);
    expect(copied.status).toBe(404);
  });

  it.each([
    ["no session", null],
    ["a made-up session", "A".repeat(43)],
  ])("cap password changes with %s by address", async (_name, session) => {
    const browser = createStranger();
    if (session !== null) browser.jar.set("session", session);
    const statuses = await postEach(browser, "/auth/password", 61, wrongChange);

    expect(statuses.slice(0, 60).every((status) => status === 404)).toBe(true);
    expect(statuses[60]).toBe(429);
  });

  it("count changes by a user without a password account", async () => {
    const owner = await createOwner();
    await signIn(owner, "ada");
    await getAuthDb().deleteFrom("password_accounts").execute();
    const statuses = await postEach(owner, "/auth/password", 6, wrongChange);

    expect(statuses).toEqual([404, 404, 404, 404, 404, 429]);
  });

  it("answer 503 when the session lookup fails, keeping the cookie", async () => {
    const owner = await createOwner();
    await signIn(owner, "ada");
    const { schema } = getAuthDb();
    await schema.alterTable("sessions").renameTo("lost").execute();
    const responses = [
      await owner.post("/auth/sign-out"),
      await owner.post("/auth/password", wrongChange),
      await owner.send("/auth/password"),
    ];
    await schema.alterTable("lost").renameTo("sessions").execute();

    expect(responses.map(({ status }) => status)).toEqual([503, 503, 503]);
    expect(owner.jar.has("session")).toBe(true);
    expect((await owner.post("/auth/sign-out")).status).toBe(303);
  });

  it("refuse a 61st sign-out without a session from one address", async () => {
    const browser = createStranger();
    const statuses = await postEach(browser, "/auth/sign-out", 61);

    expect(statuses.slice(0, 60).every((status) => status === 303)).toBe(true);
    expect(statuses[60]).toBe(429);
    expect((await createStranger().post("/auth/sign-out")).status).toBe(303);
  });
});
