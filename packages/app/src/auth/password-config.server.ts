import { createHash } from "node:crypto";

export interface Pepper {
  // In each hash: tells a sign-in which pepper made it.
  id: string;
  key: Uint8Array;
}

export interface PasswordConfig {
  canSignUp: boolean;
  checksBreaches: boolean;
  pepper: Pepper;
  // Only verifies: a sign-in rehashes with `pepper`.
  previousPepper: Pepper | null;
}

const pepperIdLabel = "acme/pepper-id/v1\0";
const minPepperBytes = 32;
// Public, so builds drop the value.
// Outside the dev server, its id is refused.
const getDevPepper = () => {
  return __ACME_DEV_SERVER__
    ? "MWYPNtaYS1idy-YEHMhzBYi6xarM3R3klGZ1bl2CeYk"
    : null;
};
export const devPepperId = "9c42c55e";

// Empty is unset: CI and compose files pass empty for a missing value.
export const readVariable = (env: Record<string, unknown>, name: string) => {
  const value = env[name];
  return typeof value === "string" && value !== "" ? value : undefined;
};

export const getPepperId = (key: Uint8Array) => {
  const hash = createHash("sha256").update(pepperIdLabel).update(key);
  return hash.digest("hex").slice(0, 8);
};

// Strict: no padding, and the encoding must be the canonical one.
const decodeBase64Url = (value: string) => {
  if (!/^[\w-]+$/u.test(value)) return null;

  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value ? new Uint8Array(bytes) : null;
};

const parsePepper = (value: string): Pepper | null => {
  const key = decodeBase64Url(value);
  if (key === null || key.length < minPepperBytes) return null;

  return { id: getPepperId(key), key };
};

const readPepper = (
  env: Record<string, unknown>,
  name: string,
  problems: string[],
) => {
  const value = readVariable(env, name);
  if (value === undefined) return null;

  const pepper = parsePepper(value);
  if (pepper === null) {
    const rule = `must be base64url of at least ${minPepperBytes} random bytes`;
    problems.push(`${name} ${rule}`);
  } else if (pepper.id === devPepperId && !__ACME_DEV_SERVER__) {
    problems.push(`${name} is the dev server's public pepper`);
    return null;
  }
  return pepper;
};

const readSwitch = (
  env: Record<string, unknown>,
  name: string,
  values: string[],
  problems: string[],
) => {
  const value = readVariable(env, name) ?? values[0] ?? "";
  if (values.includes(value)) return value;

  const quoted = values.map((entry) => `"${entry}"`).join(", ");
  problems.push(`${name} must be one of ${quoted}, or unset`);
  return null;
};

// Null when no pepper is set, or when its variables have problems.
export const readPasswordConfig = (
  env: Record<string, unknown>,
  problems: string[],
): PasswordConfig | null => {
  const count = problems.length;
  const isPepperUnset = readVariable(env, "AUTH_PASSWORD_PEPPER") === undefined;
  const devPepper = isPepperUnset ? getDevPepper() : null;
  const previousPepper = readPepper(
    env,
    "AUTH_PASSWORD_PEPPER_PREVIOUS",
    problems,
  );
  // A previous pepper left alone means the current one went missing.
  if (isPepperUnset && devPepper === null) {
    if (previousPepper) {
      problems.push("AUTH_PASSWORD_PEPPER_PREVIOUS needs AUTH_PASSWORD_PEPPER");
    }
    return null;
  }

  const pepper =
    devPepper === null
      ? readPepper(env, "AUTH_PASSWORD_PEPPER", problems)
      : parsePepper(devPepper);
  const signUp = readSwitch(
    env,
    "AUTH_PASSWORD_SIGN_UP",
    ["on", "off"],
    problems,
  );
  const breachCheck = readSwitch(
    env,
    "AUTH_PASSWORD_BREACH_CHECK",
    ["on", "off"],
    problems,
  );
  if (pepper && previousPepper?.id === pepper.id) {
    const rule = "must differ from AUTH_PASSWORD_PEPPER";
    problems.push(`AUTH_PASSWORD_PEPPER_PREVIOUS ${rule}`);
  }
  if (problems.length > count || pepper === null) return null;

  const canSignUp = signUp === "on";
  const checksBreaches = breachCheck === "on";
  return { canSignUp, checksBreaches, pepper, previousPepper };
};
