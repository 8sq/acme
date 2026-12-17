import { scrypt as runScrypt } from "node:crypto";

/**
 * scrypt's log2(N) for new hashes, and the highest one verified.
 */
// 2^17 takes 128 MiB a hash.
export const passwordCost = { log2N: 17, maxLog2N: 17 };

// Two hashes take 256 MiB. More at once would only slow each one down.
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

const deriveKey = (input: Uint8Array, salt: Uint8Array, log2N: number) => {
  const cost = 2 ** log2N;
  const blockSize = 8;
  const parallelization = 1;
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
 * scrypt with r = 8 and p = 1, 32 bytes out.
 * Null when 10 hashes are already running or waiting.
 */
export const scrypt = async (
  input: Uint8Array,
  salt: Uint8Array,
  log2N: number,
) => {
  if (!(await acquire())) return null;

  try {
    return await deriveKey(input, salt, log2N);
  } finally {
    release();
  }
};
