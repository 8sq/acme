import { scrypt as runScrypt } from "node:crypto";

/**
 * scrypt's cost for new hashes, and the most a stored one may cost to verify.
 */
// OWASP's 2^14 with p = 5: 16 MiB a hash, not 2^17's 128.
export const passwordCost = {
  log2N: 14,
  parallelization: 5,
  maxLog2N: 14,
  maxWork: 5 * 2 ** 14,
};

// The hashes run on libuv's 4 threads: 2 leave room for file and DNS work.
const maxRunning = 2;
const maxWaiting = 8;
let running = 0;
const waiting: (() => void)[] = [];

// Decides at once, so a burst is refused before any hash ends.
const acquire = () => {
  if (running < maxRunning) {
    running += 1;
    return Promise.resolve(true);
  }
  if (waiting.length >= maxWaiting) return Promise.resolve(false);

  const { promise, resolve } = Promise.withResolvers<boolean>();
  waiting.push(() => {
    resolve(true);
  });
  return promise;
};

// Hands the slot to the next waiter, so `running` never drops between them.
const release = () => {
  const next = waiting.shift();
  if (next) {
    next();
  } else {
    running -= 1;
  }
};

const deriveKey = (
  input: Uint8Array,
  salt: Uint8Array,
  log2N: number,
  parallelization: number,
) => {
  const cost = 2 ** log2N;
  const blockSize = 8;
  // OpenSSL's exact need: the default limit of 32 MiB is too little.
  const maxmem = 128 * blockSize * (cost + 2 + parallelization);
  const options = { cost, blockSize, parallelization, maxmem };
  const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
  runScrypt(input, salt, 32, options, (error, key) => {
    if (error) {
      reject(error);
    } else {
      resolve(new Uint8Array(key));
    }
  });
  return promise;
};

/**
 * scrypt with r = 8, 32 bytes out.
 * Null when 10 hashes are already running or waiting.
 */
export const scrypt = async (
  input: Uint8Array,
  salt: Uint8Array,
  log2N: number,
  parallelization: number,
) => {
  if (!(await acquire())) return null;

  try {
    return await deriveKey(input, salt, log2N, parallelization);
  } finally {
    release();
  }
};
