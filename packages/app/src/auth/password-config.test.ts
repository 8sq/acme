import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtime } from "#runtime";
import { runHealthChecks } from "../server/health.ts";
import { devPepperId, getPepperId } from "./password-config.server.ts";
import { getAuthConfig, getPasswordLogin } from "./providers.server.ts";

const isNode = runtime.name === "node";
const { env: runtimeEnv } = runtime;
const pepper = randomBytes(32).toString("base64url");
const otherPepper = randomBytes(32).toString("base64url");
const devPepper = "MWYPNtaYS1idy-YEHMhzBYi6xarM3R3klGZ1bl2CeYk";

// A fresh object: the config is cached by env object.
const setEnv = (env: Record<string, string | undefined>) => {
  runtime.env = { ...env };
};

const restore = () => {
  runtime.env = runtimeEnv;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

// Node throws on a bad config. Workers log it, so read their problems.
const readProblems = () => {
  try {
    return getAuthConfig().problems.join("\n");
  } catch (error) {
    return isNode ? String(error) : "";
  }
};

const getAuthHealth = async () => {
  const { checks } = await runHealthChecks();
  return checks.auth;
};

describe("the password config", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockReturnValue();
  });

  afterEach(restore);

  it.each([
    { env: {}, login: { canSignUp: true } },
    { env: { AUTH_PASSWORD_SIGN_UP: "" }, login: { canSignUp: true } },
    { env: { AUTH_PASSWORD_SIGN_UP: "on" }, login: { canSignUp: true } },
    { env: { AUTH_PASSWORD_SIGN_UP: "off" }, login: { canSignUp: false } },
  ])("with a pepper, reads $env as $login", ({ env, login }) => {
    setEnv({ AUTH_PASSWORD_PEPPER: pepper, ...env });
    expect(getPasswordLogin()).toEqual(login);
  });

  it("uses the dev server's pepper when none is set", () => {
    setEnv({});
    expect(getAuthConfig().password?.pepper.id).toBe(devPepperId);
  });

  it("names the dev server's pepper by its id", () => {
    const key = new Uint8Array(Buffer.from(devPepper, "base64url"));
    expect(getPepperId(key)).toBe(devPepperId);
  });

  it("reads the peppers and the breach check", () => {
    setEnv({
      AUTH_PASSWORD_PEPPER: pepper,
      AUTH_PASSWORD_PEPPER_PREVIOUS: otherPepper,
      AUTH_PASSWORD_BREACH_CHECK: "off",
    });
    const config = getAuthConfig().password;
    const key = new Uint8Array(Buffer.from(pepper, "base64url"));
    const otherKey = new Uint8Array(Buffer.from(otherPepper, "base64url"));

    expect(config).toMatchObject({
      checksBreaches: false,
      pepper: { id: getPepperId(key), key },
      previousPepper: { id: getPepperId(otherKey), key: otherKey },
    });
  });

  it("checks breaches by default", () => {
    setEnv({ AUTH_PASSWORD_PEPPER: pepper });
    expect(getAuthConfig().password?.checksBreaches).toBe(true);
  });

  it.each([
    {
      env: { AUTH_PASSWORD_SIGN_UP: "no" },
      problem: 'AUTH_PASSWORD_SIGN_UP must be one of "on", "off"',
    },
    {
      env: { AUTH_PASSWORD_BREACH_CHECK: "false" },
      problem: 'AUTH_PASSWORD_BREACH_CHECK must be one of "on", "off"',
    },
    {
      env: { AUTH_PASSWORD_PEPPER: pepper.slice(0, 42) },
      problem: "AUTH_PASSWORD_PEPPER must be base64url of at least 32",
    },
    {
      env: { AUTH_PASSWORD_PEPPER: `${pepper}=` },
      problem: "AUTH_PASSWORD_PEPPER must be base64url",
    },
    {
      env: { AUTH_PASSWORD_PEPPER: Buffer.from(pepper).toString("base64") },
      problem: "AUTH_PASSWORD_PEPPER must be base64url",
    },
    {
      env: { AUTH_PASSWORD_PEPPER: `${pepper.slice(0, -1)}Z` },
      problem: "AUTH_PASSWORD_PEPPER must be base64url",
    },
    {
      env: { AUTH_PASSWORD_PEPPER_PREVIOUS: "short" },
      problem: "AUTH_PASSWORD_PEPPER_PREVIOUS must be base64url",
    },
    {
      env: { AUTH_PASSWORD_PEPPER_PREVIOUS: pepper },
      problem: "AUTH_PASSWORD_PEPPER_PREVIOUS must differ",
    },
  ])("refuses $env", ({ env, problem }) => {
    setEnv({ AUTH_PASSWORD_PEPPER: pepper, ...env });
    expect(readProblems()).toContain(problem);
  });

  it("refuses AUTH_PASSWORD_* as a provider name", () => {
    setEnv({ AUTH_PASSWORD_PEPPER: pepper, AUTH_PASSWORD_CLIENT_ID: "id" });
    expect(readProblems()).toContain(
      "AUTH_PASSWORD_CLIENT_ID: AUTH_PASSWORD_* is reserved",
    );
  });

  it.runIf(!isNode)("stays on in a Worker beside a bad provider", () => {
    setEnv({ AUTH_PASSWORD_PEPPER: pepper, AUTH_PASSWORD_CLIENT_ID: "id" });
    expect(getPasswordLogin()).toEqual({ canSignUp: true });
  });

  it.runIf(!isNode)(
    "turns off in a Worker when its own config is bad",
    async () => {
      setEnv({ AUTH_PASSWORD_PEPPER: "short" });

      expect(getPasswordLogin()).toBeNull();
      expect(await getAuthHealth()).toBe("fail");
    },
  );

  it.each([
    {
      env: { AUTH_PASSWORD_PEPPER_PREVIOUS: pepper },
      problem: "AUTH_PASSWORD_PEPPER_PREVIOUS needs AUTH_PASSWORD_PEPPER",
    },
    {
      env: { AUTH_PASSWORD_PEPPER: devPepper },
      problem: "AUTH_PASSWORD_PEPPER is the dev server's public pepper",
    },
    {
      env: {
        AUTH_PASSWORD_PEPPER: pepper,
        AUTH_PASSWORD_PEPPER_PREVIOUS: devPepper,
      },
      problem: "AUTH_PASSWORD_PEPPER_PREVIOUS is the dev server's",
    },
  ])("outside the dev server, refuses $env", ({ env, problem }) => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    setEnv(env);
    expect(readProblems()).toContain(problem);
  });

  it.each([
    {},
    { AUTH_PASSWORD_PEPPER: "" },
    { AUTH_PASSWORD_SIGN_UP: "off", AUTH_PASSWORD_BREACH_CHECK: "off" },
  ])("outside the dev server, is off without a pepper: %j", async (env) => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    setEnv(env);

    expect(getPasswordLogin()).toBeNull();
    expect(getAuthConfig().problems).toEqual([]);
    expect(await getAuthHealth()).toBe("pass");
  });
});
