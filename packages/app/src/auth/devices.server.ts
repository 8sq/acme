import { createHmac, timingSafeEqual } from "node:crypto";
import { redirectTo } from "./flow.server.ts";
import type { PasswordAccount } from "./password-accounts.server.ts";
import type { PasswordConfig, Pepper } from "./password-config.server.ts";
import { readCookieValues, serializeCookie } from "./sessions.server.ts";
import { clearLastLogin } from "./silent.server.ts";

const deviceCookie = "auth_device";
const deviceSeconds = 400 * 24 * 60 * 60;
const deviceLabel = "acme/auth-device/v1";
const identifierLabel = "acme/auth-identifier/v1";
const maxRawIdentifierLength = 254;
const partPattern = /^[\w-]{43}$/u;

// Length-prefixed, so no split of the parts can pass for another.
const computeMac = (key: Uint8Array, parts: string[]) => {
  const hmac = createHmac("sha256", key);
  for (const part of parts) {
    const bytes = Buffer.from(part);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hmac.update(length).update(bytes);
  }
  return hmac.digest();
};

// Canonical only: 43 characters hold 2 spare bits, so 4 spellings decode alike.
const decodePart = (part: string) => {
  if (!partPattern.test(part)) return null;

  const bytes = Buffer.from(part, "base64url");
  return bytes.toString("base64url") === part ? bytes : null;
};

const signDevice = (
  pepper: Pepper,
  id: string,
  userId: string,
  generation: number,
) => {
  return computeMac(pepper.key, [deviceLabel, id, userId, String(generation)]);
};

// A new id each time, signed with the current pepper.
export const serializeDeviceCookie = (
  { pepper }: PasswordConfig,
  userId: string,
  generation: number,
) => {
  const id = crypto.getRandomValues(Buffer.alloc(32)).toString("base64url");
  const mac = signDevice(pepper, id, userId, generation).toString("base64url");
  return serializeCookie(deviceCookie, `${id}.${mac}`, deviceSeconds);
};

const readDevice = (request: Request) => {
  const values = readCookieValues(request, deviceCookie);
  const [value] = values;
  if (value === undefined || values.length > 1) return null;

  const [id = "", macText = "", ...rest] = value.split(".");
  const mac = decodePart(macText);
  return decodePart(id) && mac && rest.length === 0 ? { id, mac } : null;
};

// Shaped like real ones, so the MAC hashes as many blocks either way.
const fakeUserId = "00000000-0000-0000-0000-000000000000";
const fakeGeneration = 0;

// The id of a cookie signed for this account and generation, else null.
// Costs the same whether `account` is null or not: no account enumeration.
export const findKnownDevice = (
  request: Request,
  account: PasswordAccount | null,
  { pepper, previousPepper }: PasswordConfig,
) => {
  const device = readDevice(request);
  if (device === null) return null;

  const userId = account?.userId ?? fakeUserId;
  const generation = account?.generation ?? fakeGeneration;
  const isSignedWith = (key: Pepper) => {
    const mac = signDevice(key, device.id, userId, generation);
    return timingSafeEqual(mac, device.mac);
  };
  // Both run, so the answer takes as long whichever pepper signed it.
  const matches = [pepper, previousPepper].map((key) => {
    return key !== null && isSignedWith(key);
  });
  return account !== null && matches.includes(true) ? device.id : null;
};

// An HMAC, so no store holds identifiers. Unnormalizable ones count raw.
export const getIdentifierKey = (
  { pepper }: PasswordConfig,
  identifier: string,
  normalized: string | null,
) => {
  const parts =
    normalized === null
      ? [identifierLabel, "raw", identifier.slice(0, maxRawIdentifierLength)]
      : [identifierLabel, "normalized", normalized];
  return computeMac(pepper.key, parts).toString("base64url");
};

// Without the clear, a silent OIDC sign-in would swap in the last OIDC user.
export const redirectSignedIn = (
  returnTo: string,
  sessionCookie: string,
  account: { config: PasswordConfig; userId: string; generation: number },
) => {
  const { config, userId, generation } = account;
  const device = serializeDeviceCookie(config, userId, generation);
  return redirectTo(returnTo, [sessionCookie, clearLastLogin(), device]);
};
