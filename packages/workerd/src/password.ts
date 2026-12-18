import { scrypt as runScrypt } from "node:crypto";

/**
 * scrypt's log2(N) for new hashes, and the highest one verified.
 */
// Measured: 2^11 took about 5 ms of CPU, too much for the free plan's 10 ms.
// Never lower maxLog2N below a stored N: those users could no longer sign in.
export const passwordCost = { log2N: 10, maxLog2N: 10 };

/**
 * scrypt with r = 8 and p = 1, 32 bytes out.
 * Never null: nothing queues here.
 */
export const scrypt = (
  input: Uint8Array,
  salt: Uint8Array,
  log2N: number,
): Promise<Uint8Array | null> => {
  const cost = 2 ** log2N;
  const blockSize = 8;
  const parallelization = 1;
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
