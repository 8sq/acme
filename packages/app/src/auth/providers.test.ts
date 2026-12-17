import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtime } from "#runtime";
import { runHealthChecks } from "../server/health.ts";
import {
  getAuthConfig,
  getAuthProviders,
  hasTestLogin,
} from "./providers.server.ts";

const isNode = runtime.name === "node";
const { env: runtimeEnv } = runtime;
const google = {
  AUTH_GOOGLE_CLIENT_ID: "id",
  AUTH_GOOGLE_CLIENT_SECRET: "secret",
};

// A fresh object: the config is cached by env object.
const setEnv = (env: Record<string, string | undefined>) => {
  runtime.env = { ...env };
};

const restore = () => {
  runtime.env = runtimeEnv;
  runtime.publicOrigin = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

const getAuthHealth = async () => {
  const { checks } = await runHealthChecks();
  return checks.auth;
};

describe("the providers", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockReturnValue();
  });

  afterEach(restore);

  it("are none without variables, and the check passes", async () => {
    setEnv({});

    expect(getAuthProviders()).toEqual([]);
    expect(hasTestLogin()).toBe(false);
    expect(await getAuthHealth()).toBe("pass");
  });

  it.each([
    { env: google, providers: [{ name: "google", label: "Google" }] },
    {
      env: {
        AUTH_OIDC_CLIENT_ID: "id",
        AUTH_OIDC_CLIENT_SECRET: "secret",
        AUTH_OIDC_ISSUER: "https://sso.example/realms/main",
      },
      providers: [{ name: "oidc", label: "Single sign-on" }],
    },
    {
      env: {
        ...google,
        AUTH_GOOGLE_LABEL: "Gmail",
        AUTH_KEYCLOAK2_CLIENT_ID: "id",
        AUTH_KEYCLOAK2_CLIENT_SECRET: "secret",
        AUTH_KEYCLOAK2_ISSUER: "https://sso.example",
      },
      providers: [
        { name: "google", label: "Gmail" },
        { name: "keycloak2", label: "keycloak2" },
      ],
    },
    {
      env: { ...google, AUTH_GOOGLE_LABEL: "", AUTH_OTHER_CLIENT_ID: "" },
      providers: [{ name: "google", label: "Google" }],
    },
    {
      env: { ...google, AUTH_TOKEN: "x", auth_other_client_id: "x" },
      providers: [{ name: "google", label: "Google" }],
    },
  ])("read $providers", ({ env, providers }) => {
    setEnv(env);
    expect(getAuthProviders()).toEqual(providers);
  });

  it("take an http issuer on a loopback host in the dev server", () => {
    setEnv({
      AUTH_LOCAL_CLIENT_ID: "id",
      AUTH_LOCAL_CLIENT_SECRET: "secret",
      AUTH_LOCAL_ISSUER: "http://localhost:9091",
    });
    expect(getAuthProviders()).toEqual([{ name: "local", label: "local" }]);
  });
});

const invalidConfigs = [
  {
    env: { AUTH_GOOGLE_CLIENT_ID: "id" },
    problem: "AUTH_GOOGLE_CLIENT_SECRET is missing",
  },
  {
    env: { AUTH_GOOGLE_CLIENT_SECRET: "secret" },
    problem: "AUTH_GOOGLE_CLIENT_ID is missing",
  },
  {
    env: { AUTH_SSO_CLIENT_ID: "id", AUTH_SSO_CLIENT_SECRET: "secret" },
    problem: "AUTH_SSO_ISSUER is missing",
  },
  {
    env: { AUTH_MY_SSO_CLIENT_ID: "id" },
    problem: 'AUTH_MY_SSO_CLIENT_ID: a name is letters and digits, no "_"',
  },
  {
    env: { AUTH_1SSO_CLIENT_ID: "id" },
    problem: "AUTH_1SSO_CLIENT_ID: a name is",
  },
  {
    env: { AUTH_TEST_CLIENT_ID: "id" },
    problem: "AUTH_TEST_CLIENT_ID: AUTH_TEST_* is reserved",
  },
  ...[
    "http://sso.example",
    "https://sso.example?realm=main",
    "https://sso.example#main",
    "https://sso.example?",
    "https://user:password@sso.example",
    "sso.example",
    "https://sso.example/.well-known/openid-configuration",
  ].map((issuer) => ({
    env: { ...google, AUTH_GOOGLE_ISSUER: issuer },
    problem:
      "AUTH_GOOGLE_ISSUER must be an https URL with no query, hash or /.well-known/",
  })),
  {
    env: { ACME_TEST_LOGIN: "true" },
    problem: 'ACME_TEST_LOGIN must be "enabled" or unset',
  },
  {
    env: { ...google, ACME_TEST_LOGIN: "enabled" },
    problem: "ACME_TEST_LOGIN cannot be on beside AUTH_* providers",
  },
];

describe("an invalid config", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockReturnValue();
  });

  afterEach(restore);

  it.runIf(isNode).each(invalidConfigs)(
    "stops Node: $problem",
    ({ env, problem }) => {
      setEnv(env);
      expect(getAuthConfig).toThrow(problem);
    },
  );

  it.runIf(!isNode).each(invalidConfigs)(
    "turns that sign-in off on workerd, logging once: $problem",
    async ({ env, problem }) => {
      const logError = vi.spyOn(console, "error").mockReturnValue();
      setEnv({
        ...env,
        AUTH_OK_CLIENT_ID: "id",
        AUTH_OK_CLIENT_SECRET: "secret",
        AUTH_OK_ISSUER: "https://ok.example",
      });
      getAuthConfig();
      const providers = getAuthProviders();

      expect(providers.map(({ name }) => name)).not.toContain("test");
      expect(providers).toContainEqual({ name: "ok", label: "ok" });
      expect(hasTestLogin()).toBe(false);
      expect(logError).toHaveBeenCalledOnce();
      expect(logError).toHaveBeenCalledWith(expect.stringContaining(problem));
      expect(await getAuthHealth()).toBe("fail");
    },
  );

  it.runIf(!isNode)("never names a variable in the health check", async () => {
    setEnv({ AUTH_GOOGLE_CLIENT_ID: "id" });
    const health = await runHealthChecks();

    expect(JSON.stringify(health)).not.toContain("AUTH_");
  });

  it.runIf(isNode)("stops Node on an http issuer in a build", () => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    runtime.publicOrigin = "https://ygoma.test";
    setEnv({ ...google, AUTH_GOOGLE_ISSUER: "http://localhost:9091" });

    expect(getAuthConfig).toThrow("AUTH_GOOGLE_ISSUER must be an https URL");
  });

  it.runIf(!isNode)("turns off an http issuer in a Worker build", () => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    setEnv({ ...google, AUTH_GOOGLE_ISSUER: "http://localhost:9091" });

    expect(getAuthProviders()).toEqual([]);
  });

  it.runIf(isNode)(
    "stops Node outside the dev server without PUBLIC_ORIGIN",
    () => {
      vi.stubGlobal("__ACME_DEV_SERVER__", false);
      setEnv(google);

      expect(getAuthConfig).toThrow("PUBLIC_ORIGIN is needed");
    },
  );
});

describe("the test login", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockReturnValue();
  });

  afterEach(restore);

  it("is on in the dev server", () => {
    setEnv({ ACME_TEST_LOGIN: "enabled" });
    expect(hasTestLogin()).toBe(true);
  });

  it.runIf(isNode)("stops a Node build", () => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    setEnv({ ACME_TEST_LOGIN: "enabled", BASIC_AUTH: "a:b" });

    expect(getAuthConfig).toThrow("works on Node in the dev server only");
  });

  it.runIf(!isNode).each([
    { env: { ACME_TEST_LOGIN: "enabled", BASIC_AUTH: "a:b" }, isOn: true },
    { env: { ACME_TEST_LOGIN: "enabled", BASIC_AUTH: "" }, isOn: false },
    { env: { ACME_TEST_LOGIN: "enabled" }, isOn: false },
  ])("is on in a Worker with $env: $isOn", async ({ env, isOn }) => {
    vi.stubGlobal("__ACME_DEV_SERVER__", false);
    setEnv({ ...env, AUTH_PASSWORD: "off" });

    expect(hasTestLogin()).toBe(isOn);
    expect(await getAuthHealth()).toBe(isOn ? "pass" : "fail");
  });
});
