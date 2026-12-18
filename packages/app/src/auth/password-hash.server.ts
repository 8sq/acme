import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { passwordCost, scrypt } from "#runtime/password";
import type { PasswordConfig, Pepper } from "./password-config.server.ts";

// `refused`: a stored hash this server cannot check, already logged.
export type Verification =
  | { result: "match"; needsRehash: boolean }
  | { result: "mismatch" | "refused" | "busy" };

interface StoredHash {
  log2N: number;
  parallelization: number;
  pepperId: string;
  salt: Uint8Array;
  hash: Uint8Array;
}

const inputLabel = "acme/password/v1\0";
const saltBytes = 16;
const hashBytes = 32;
// For unknown users: the same work as a real check, never a match.
const dummySalt = new Uint8Array(saltBytes);
const paramsPattern = /^n=([1-9]\d?),r=8,p=([1-9]\d?),k=([\da-f]{8})$/u;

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

const formatHash = (stored: StoredHash) => {
  const { log2N, parallelization, pepperId, salt, hash } = stored;
  const params = `n=${log2N},r=8,p=${parallelization},k=${pepperId}`;
  return `scrypt$${params}$${encodeBase64Url(salt)}$${encodeBase64Url(hash)}`;
};

const parseHash = (stored: string): StoredHash | null => {
  const [algorithm, params = "", salt = "", hash = "", ...rest] =
    stored.split("$");
  const match = paramsPattern.exec(params);
  if (algorithm !== "scrypt" || !match || rest.length > 0) return null;

  const [, log2N = "", parallelization = "", pepperId = ""] = match;
  const decodedSalt = decodeBase64Url(salt, saltBytes);
  const decodedHash = decodeBase64Url(hash, hashBytes);
  if (!decodedSalt || !decodedHash) return null;

  return {
    log2N: Number(log2N),
    parallelization: Number(parallelization),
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
  const { log2N, parallelization } = passwordCost;
  const input = prepareInput(password, pepper);
  const hash = await scrypt(input, salt, log2N, parallelization);
  if (hash === null) return null;

  return formatHash({
    log2N,
    parallelization,
    pepperId: pepper.id,
    salt,
    hash,
  });
};

// scrypt's CPU time grows with N times p; r is pinned.
const getWork = ({
  log2N,
  parallelization,
}: Pick<StoredHash, "log2N" | "parallelization">) => {
  return 2 ** log2N * parallelization;
};

// Memory grows with N alone, CPU with N times p: each has its own limit.
const getCostProblem = (parsed: StoredHash) => {
  const { maxLog2N, maxWork } = passwordCost;
  if (parsed.log2N > maxLog2N) {
    return `log2(N) ${parsed.log2N} is over ${maxLog2N}`;
  }
  const work = getWork(parsed);
  return work > maxWork ? `N times p ${work} is over ${maxWork}` : null;
};

const findPepper = (config: PasswordConfig, id: string) => {
  const { pepper, previousPepper } = config;
  return [pepper, previousPepper].find((known) => known?.id === id) ?? null;
};

// Upward only. Less memory at equal CPU is weaker: cracking costs N^2 p.
const isWeaker = (parsed: StoredHash) => {
  const isLessMemory = parsed.log2N < passwordCost.log2N;
  return isLessMemory || getWork(parsed) < getWork(passwordCost);
};

// Hashes only the dummy, so the answer is as slow as for an unknown user.
const refuseCostlyHash = async (
  password: string,
  problem: string,
  config: PasswordConfig,
): Promise<Verification> => {
  console.error(`a stored password hash is too costly to check: ${problem}`);
  const { log2N, parallelization } = passwordCost;
  const input = prepareInput(password, config.pepper);
  const dummy = await scrypt(input, dummySalt, log2N, parallelization);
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
  const costProblem = parsed && getCostProblem(parsed);
  if (costProblem) return refuseCostlyHash(password, costProblem, config);

  const pepper = parsed && findPepper(config, parsed.pepperId);
  if (parsed && !pepper) {
    console.error(
      `a stored password hash has unknown pepper ${parsed.pepperId}`,
    );
  }

  const input = prepareInput(password, pepper ?? config.pepper);
  const salt = parsed?.salt ?? dummySalt;
  // An unknown pepper costs the runtime's work, like an unknown user.
  const { log2N, parallelization } = parsed && pepper ? parsed : passwordCost;
  const hash = await scrypt(input, salt, log2N, parallelization);
  if (hash === null) return { result: "busy" };
  if (!parsed || !pepper) {
    return { result: stored === null ? "mismatch" : "refused" };
  }
  if (!timingSafeEqual(hash, parsed.hash)) return { result: "mismatch" };

  const needsRehash = isWeaker(parsed) || pepper.id !== config.pepper.id;
  return { result: "match", needsRehash };
};
