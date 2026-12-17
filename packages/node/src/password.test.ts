import { describe, expect, it } from "vitest";
import { scrypt } from "./password.ts";

const input = new Uint8Array(32);
const salt = new Uint8Array(16);

describe("scrypt", () => {
  it("runs 2 hashes, queues 8 and refuses the rest at once", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => scrypt(input, salt, 10)),
    );
    const refused = results.filter((result) => result === null);

    expect(refused).toHaveLength(2);
    expect(results.slice(0, 10).every((result) => result?.length === 32)).toBe(
      true,
    );
  });

  it("takes hashes again once the queue drains", async () => {
    await Promise.all(
      Array.from({ length: 12 }, () => scrypt(input, salt, 10)),
    );
    expect(await scrypt(input, salt, 10)).toHaveLength(32);
  });

  it("frees its slot when a hash fails", async () => {
    const failing = Array.from({ length: 10 }, () => scrypt(input, salt, 0));
    const settled = await Promise.allSettled(failing);

    expect(settled.every(({ status }) => status === "rejected")).toBe(true);
    expect(await scrypt(input, salt, 10)).toHaveLength(32);
  });

  it("hashes at N = 2^17 within its memory limit", async () => {
    expect(await scrypt(input, salt, 17)).toHaveLength(32);
  });
});
