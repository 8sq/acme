import { runtime } from "#runtime";
import { addHealthCheck } from "../server/health.ts";
import { type AuthProvider, createOidcProvider } from "./oidc.server.ts";
import {
  type PasswordConfig,
  readPasswordConfig,
  readVariable,
} from "./password-config.server.ts";

interface AuthConfig {
  providers: Map<string, AuthProvider>;
  hasTestLogin: boolean;
  password: PasswordConfig | null;
  problems: string[];
}

const variablePattern = /^AUTH_(.+)_(?:CLIENT_ID|CLIENT_SECRET|ISSUER|LABEL)$/u;
// No `_`: AUTH_A_B_ISSUER would read as name A_B or as A with field B_ISSUER.
const upperNamePattern = /^[A-Z][A-Z0-9]*$/u;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

const defaults = new Map([
  ["google", { issuer: "https://accounts.google.com", label: "Google" }],
  ["oidc", { issuer: undefined, label: "Single sign-on" }],
]);

const isValidIssuer = (issuer: string) => {
  const url = URL.parse(issuer);
  // A `/.well-known/` URL would skip the check of the issuer it names.
  const isPlain =
    url && !/[?#]/u.test(issuer) && !issuer.includes("/.well-known/");
  if (!isPlain || url.username || url.password) return false;
  if (url.protocol === "https:") return true;

  // A local provider in development; deployed builds never talk http.
  const isLoopback = loopbackHosts.has(url.hostname);
  return url.protocol === "http:" && isLoopback && __ACME_DEV_SERVER__;
};

const readProviderNames = (
  env: Record<string, unknown>,
  problems: string[],
) => {
  const names = new Set<string>();
  for (const variable of Object.keys(env).toSorted()) {
    const upperName = variablePattern.exec(variable)?.[1];
    if (upperName === undefined || !readVariable(env, variable)) continue;

    if (!upperNamePattern.test(upperName)) {
      problems.push(`${variable}: a name is letters and digits, no "_"`);
    } else if (upperName === "TEST" || upperName === "PASSWORD") {
      problems.push(`${variable}: AUTH_${upperName}_* is reserved`);
    } else {
      names.add(upperName.toLowerCase());
    }
  }
  return names;
};

const readProvider = (
  env: Record<string, unknown>,
  name: string,
  problems: string[],
) => {
  const prefix = `AUTH_${name.toUpperCase()}`;
  const clientId = readVariable(env, `${prefix}_CLIENT_ID`);
  const clientSecret = readVariable(env, `${prefix}_CLIENT_SECRET`);
  const issuer =
    readVariable(env, `${prefix}_ISSUER`) ?? defaults.get(name)?.issuer;
  const label =
    readVariable(env, `${prefix}_LABEL`) ?? defaults.get(name)?.label ?? name;
  const count = problems.length;

  if (clientId === undefined) {
    problems.push(`${prefix}_CLIENT_ID is missing beside other ${prefix}_*`);
  }
  if (clientSecret === undefined) {
    problems.push(`${prefix}_CLIENT_SECRET is missing`);
  }
  if (issuer === undefined) {
    problems.push(`${prefix}_ISSUER is missing`);
  } else if (!isValidIssuer(issuer)) {
    const rule = "must be an https URL with no query, hash or /.well-known/";
    problems.push(`${prefix}_ISSUER ${rule}`);
  }
  if (problems.length > count || !clientId || !clientSecret || !issuer) {
    return null;
  }

  return createOidcProvider({ name, label, issuer, clientId, clientSecret });
};

const readTestLogin = (
  env: Record<string, unknown>,
  hasProviders: boolean,
  problems: string[],
) => {
  const value = readVariable(env, "ACME_TEST_LOGIN");
  if (value === undefined) return false;

  if (value !== "enabled") {
    problems.push('ACME_TEST_LOGIN must be "enabled" or unset');
  } else if (hasProviders) {
    problems.push("ACME_TEST_LOGIN cannot be on beside AUTH_* providers");
  } else if (__ACME_DEV_SERVER__) {
    return true;
  } else if (runtime.name === "node") {
    problems.push("ACME_TEST_LOGIN works on Node in the dev server only");
  } else if (readVariable(env, "BASIC_AUTH") === undefined) {
    // Production Workers have no BASIC_AUTH: previews and staging do.
    problems.push("ACME_TEST_LOGIN needs BASIC_AUTH");
  } else {
    return true;
  }
  return false;
};

const parseAuthConfig = (env: Record<string, unknown>): AuthConfig => {
  const problems: string[] = [];
  const names = readProviderNames(env, problems);
  const providers = new Map<string, AuthProvider>();
  for (const name of names) {
    const provider = readProvider(env, name, problems);
    if (provider) providers.set(name, provider);
  }

  const needsOrigin = runtime.name === "node" && !__ACME_DEV_SERVER__;
  if (needsOrigin && names.size > 0 && runtime.publicOrigin === null) {
    problems.push("PUBLIC_ORIGIN is needed beside AUTH_* providers");
  }

  const hasTestLogin = readTestLogin(env, names.size > 0, problems);
  const password = readPasswordConfig(env, problems);
  const config = { providers, hasTestLogin, password, problems };
  if (problems.length === 0) return config;

  const message = `invalid auth config:\n${problems.join("\n")}`;
  if (runtime.name === "node") throw new Error(message);

  console.error(`${message}\nThe sign-ins named above are off.`);
  return config;
};

// By env object: one parse per isolate, and a new one when a test swaps it.
const configs = new WeakMap<object, AuthConfig>();

export const getAuthConfig = () => {
  const { env } = runtime;
  const known = configs.get(env);
  if (known) return known;

  const config = parseAuthConfig(env);
  configs.set(env, config);
  return config;
};

// Node refuses to start: the server imports this through the auth routes.
if (runtime.name === "node") getAuthConfig();

addHealthCheck("auth", () => {
  if (getAuthConfig().problems.length > 0) {
    throw new Error("the auth config is invalid: see the logs");
  }
});

/**
 * The sign-in providers turned on, in name order, for the sign-in forms.
 */
export const getAuthProviders = () => {
  const providers = [...getAuthConfig().providers.values()];
  return providers.map(({ name, label }) => ({ name, label }));
};

/**
 * Whether `/auth/test` signs anyone in by name, as on previews.
 */
export const hasTestLogin = () => {
  return getAuthConfig().hasTestLogin;
};

/**
 * Null when password sign-in is off, for the sign-in forms.
 */
export const getPasswordLogin = () => {
  const { password } = getAuthConfig();
  return password && { canSignUp: password.canSignUp };
};
