import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { passwordCost, scrypt } from "#runtime/password";
import type { PasswordConfig, Pepper } from "./password-config.server.ts";

// `refused`: a stored hash this server cannot check, already logged.
export type Verification =
  | { result: "match"; needsRehash: boolean }
  | { result: "mismatch" | "refused" | "busy" };

interface StoredHash {
  log2N: number;
  pepperId: string;
  salt: Uint8Array;
  hash: Uint8Array;
}

const inputLabel = "acme/password/v1\0";
const saltBytes = 16;
const hashBytes = 32;
// For unknown users: the same work as a real check, never a match.
const dummySalt = new Uint8Array(saltBytes);
const paramsPattern = /^n=([1-9]\d?),r=8,p=1,k=([\da-f]{8})$/u;

// A stolen database alone cannot be cracked without the pepper.
const prepareInput = (password: string, pepper: Pepper) => {
  const hmac = createHmac("sha256", pepper.key).update(inputLabel);
  return new Uint8Array(hmac.update(password.normalize("NFC")).digest());
};

const encodeBase64Url = (bytes: Uint8Array) => {
  return Buffer.from(bytes).toString("base64url");
};

const decodeBase64Url = (value: string, length: number) => {
  if (!/^[\w-]+$/u.test(value)) return null;

  const bytes = Buffer.from(value, "base64url");
  const isCanonical = bytes.toString("base64url") === value;
  return isCanonical && bytes.length === length ? new Uint8Array(bytes) : null;
};

const formatHash = ({ log2N, pepperId, salt, hash }: StoredHash) => {
  const params = `n=${log2N},r=8,p=1,k=${pepperId}`;
  return `scrypt$${params}$${encodeBase64Url(salt)}$${encodeBase64Url(hash)}`;
};

const parseHash = (stored: string): StoredHash | null => {
  const [algorithm, params = "", salt = "", hash = "", ...rest] =
    stored.split("$");
  const match = paramsPattern.exec(params);
  if (algorithm !== "scrypt" || !match || rest.length > 0) return null;

  const [, log2N = "", pepperId = ""] = match;
  const decodedSalt = decodeBase64Url(salt, saltBytes);
  const decodedHash = decodeBase64Url(hash, hashBytes);
  if (!decodedSalt || !decodedHash) return null;

  return {
    log2N: Number(log2N),
    pepperId,
    salt: decodedSalt,
    hash: decodedHash,
  };
};

// Null when too many hashes are running.
export const hashPassword = async (
  password: string,
  { pepper }: PasswordConfig,
) => {
  const salt = new Uint8Array(randomBytes(saltBytes));
  const { log2N } = passwordCost;
  const hash = await scrypt(prepareInput(password, pepper), salt, log2N);
  if (hash === null) return null;

  return formatHash({ log2N, pepperId: pepper.id, salt, hash });
};

const findPepper = (config: PasswordConfig, id: string) => {
  const { pepper, previousPepper } = config;
  return [pepper, previousPepper].find((known) => known?.id === id) ?? null;
};

// Hashes only the dummy, so the answer is as slow as for an unknown user.
const refuseCostlyHash = async (
  password: string,
  log2N: number,
  config: PasswordConfig,
): Promise<Verification> => {
  const limit = `log2(N) ${log2N} is over ${passwordCost.maxLog2N}`;
  console.error(`a stored password hash is too costly to check: ${limit}`);
  const input = prepareInput(password, config.pepper);
  const dummy = await scrypt(input, dummySalt, passwordCost.log2N);
  return { result: dummy === null ? "busy" : "refused" };
};

// A null hash, for an unknown user, takes the same time.
export const verifyPassword = async (
  password: string,
  stored: string | null,
  config: PasswordConfig,
): Promise<Verification> => {
  const parsed = stored === null ? null : parseHash(stored);
  if (stored !== null && parsed === null) {
    console.error("a stored password hash is malformed");
  }
  if (parsed && parsed.log2N > passwordCost.maxLog2N) {
    return refuseCostlyHash(password, parsed.log2N, config);
  }

  const pepper = parsed && findPepper(config, parsed.pepperId);
  if (parsed && !pepper) {
    console.error(
      `a stored password hash has unknown pepper ${parsed.pepperId}`,
    );
  }

  const input = prepareInput(password, pepper ?? config.pepper);
  const salt = parsed?.salt ?? dummySalt;
  const log2N = parsed?.log2N ?? passwordCost.log2N;
  const hash = await scrypt(input, salt, log2N);
  if (hash === null) return { result: "busy" };
  if (!parsed || !pepper) {
    return { result: stored === null ? "mismatch" : "refused" };
  }
  if (!timingSafeEqual(hash, parsed.hash)) return { result: "mismatch" };

  const needsRehash =
    parsed.log2N < passwordCost.log2N || pepper.id !== config.pepper.id;
  return { result: "match", needsRehash };
};
