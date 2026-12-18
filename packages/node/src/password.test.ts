import { describe, expect, it } from "vitest";
import { passwordCost, scrypt } from "./password.ts";

const input = new Uint8Array(32);
const salt = new Uint8Array(16);

describe("scrypt", () => {
  it("runs 2 hashes, queues 8 and refuses the rest at once", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => scrypt(input, salt, 10, 1)),
    );
    const refused = results.filter((result) => result === null);

    expect(refused).toHaveLength(2);
    expect(results.slice(0, 10).every((result) => result?.length === 32)).toBe(
      true,
    );
  });

  it("takes hashes again once the queue drains", async () => {
    await Promise.all(
      Array.from({ length: 12 }, () => scrypt(input, salt, 10, 1)),
    );
    expect(await scrypt(input, salt, 10, 1)).toHaveLength(32);
  });

  it("frees its slot when a hash fails", async () => {
    const failing = Array.from({ length: 10 }, () => scrypt(input, salt, 0, 1));
    const settled = await Promise.allSettled(failing);

    expect(settled.every(({ status }) => status === "rejected")).toBe(true);
    expect(await scrypt(input, salt, 10, 1)).toHaveLength(32);
  });

  it("hashes at its own cost within its memory limit", async () => {
    const { log2N, parallelization } = passwordCost;
    expect(await scrypt(input, salt, log2N, parallelization)).toHaveLength(32);
  });
});
