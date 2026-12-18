import { createHmac, randomBytes } from "node:crypto";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { passwordCost, scrypt } from "#runtime/password";
import {
  getPepperId,
  type PasswordConfig,
  type Pepper,
} from "./password-config.server.ts";
import { hashPassword, verifyPassword } from "./password-hash.server.ts";

const createPepper = (): Pepper => {
  const key = new Uint8Array(randomBytes(32));
  return { id: getPepperId(key), key };
};

const pepper = createPepper();
const otherPepper = createPepper();
const config: PasswordConfig = {
  canSignUp: true,
  checksBreaches: false,
  pepper,
  previousPepper: null,
};

// What hashPassword() makes, at another cost.
const forgeHash = (stored: string, log2N: number) => {
  const [algorithm, params = "", ...rest] = stored.split("$");
  const changed = params.replace(/n=\d+/u, `n=${log2N}`);
  return [algorithm, changed, ...rest].join("$");
};

const hash = async (password: string, using = config) => {
  const stored = await hashPassword(password, using);
  if (stored === null) throw new Error("busy");
  return stored;
};

describe("scrypt", () => {
  it("gives RFC 7914's output", async () => {
    const encoder = new TextEncoder();
    const input = encoder.encode("pleaseletmein");
    const salt = encoder.encode("SodiumChloride");
    const key = await scrypt(input, salt, 14, 1);

    expect(Buffer.from(key ?? []).toString("hex")).toBe(
      "7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2",
    );
  });
});

describe("a password hash", () => {
  let logError: MockInstance<typeof console.error>;

  beforeEach(() => {
    logError = vi.spyOn(console, "error").mockReturnValue();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names its cost and pepper, with a fresh salt each time", async () => {
    const first = await hash("correct horse");
    const second = await hash("correct horse");
    const { log2N, parallelization } = passwordCost;
    const params = `n=${log2N},r=8,p=${parallelization},k=${pepper.id}`;

    expect(first).toMatch(
      new RegExp(String.raw`^scrypt\$${params}\$[\w-]{22}\$[\w-]{43}$`, "u"),
    );
    expect(first).not.toBe(second);
  });

  it("matches its password only, in any Unicode normal form", async () => {
    const stored = await hash("caf\u00E9 au lait");

    expect(await verifyPassword("cafe\u0301 au lait", stored, config)).toEqual({
      result: "match",
      needsRehash: false,
    });
    expect(await verifyPassword("café au lai", stored, config)).toEqual({
      result: "mismatch",
    });
    expect(await verifyPassword(" café au lait", stored, config)).toEqual({
      result: "mismatch",
    });
  });

  it("never matches without one", async () => {
    expect(await verifyPassword("anything", null, config)).toEqual({
      result: "mismatch",
    });
  });

  it("needs the pepper it was made with", async () => {
    const stored = await hash("correct horse");
    const otherConfig = { ...config, pepper: otherPepper };

    expect(await verifyPassword("correct horse", stored, otherConfig)).toEqual({
      result: "refused",
    });
    expect(logError).toHaveBeenCalledWith(
      `a stored password hash has unknown pepper ${pepper.id}`,
    );
  });

  it("matches with the previous pepper, asking for a rehash", async () => {
    const stored = await hash("correct horse");
    const rotated = { ...config, pepper: otherPepper, previousPepper: pepper };

    expect(await verifyPassword("correct horse", stored, rotated)).toEqual({
      result: "match",
      needsRehash: true,
    });
  });

  it("asks for a rehash below this server's cost", async () => {
    const input = await hash("correct horse");
    const [, , salt = ""] = input.split("$");
    const log2N = passwordCost.log2N - 1;
    // The same input and salt at a lower cost, as an older build made it.
    const hmac = createHmac("sha256", pepper.key).update("acme/password/v1\0");
    const prepared = new Uint8Array(hmac.update("correct horse").digest());
    const saltBytes = new Uint8Array(Buffer.from(salt, "base64url"));
    const { parallelization } = passwordCost;
    const weak = await scrypt(prepared, saltBytes, log2N, parallelization);
    const stored = forgeHash(input, log2N).replace(
      /[\w-]{43}$/u,
      Buffer.from(weak ?? []).toString("base64url"),
    );

    expect(await verifyPassword("correct horse", stored, config)).toEqual({
      result: "match",
      needsRehash: true,
    });
  });

  it.each([
    "",
    "garbage",
    "bcrypt$n=17,r=8,p=1,k=00000000$AAAAAAAAAAAAAAAAAAAAAA$x",
    "scrypt$n=11,r=16,p=1,k=00000000$AAAAAAAAAAAAAAAAAAAAAA$x",
    "scrypt$n=11,r=8,p=0,k=00000000$AAAAAAAAAAAAAAAAAAAAAA$x",
    "scrypt$n=11,r=8,p=02,k=00000000$AAAAAAAAAAAAAAAAAAAAAA$x",
    "scrypt$n=011,r=8,p=1,k=00000000$AAAAAAAAAAAAAAAAAAAAAA$x",
    "scrypt$n=11,r=8,p=1,k=0000000G$AAAAAAAAAAAAAAAAAAAAAA$x",
    "scrypt$n=11,k=00000000,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$x",
  ])("refuses the malformed %j", async (stored) => {
    expect(await verifyPassword("x", stored, config)).toEqual({
      result: "refused",
    });
    expect(logError).toHaveBeenCalledWith(
      "a stored password hash is malformed",
    );
  });

  it.each([
    { name: "a short salt", pattern: /\$[\w-]{22}\$/u, value: "$AAAA$" },
    { name: "a padded hash", pattern: /$/u, value: "=" },
    { name: "an extra field", pattern: /$/u, value: "$x" },
    {
      name: "a non-canonical salt",
      pattern: /.\$([\w-]{43})$/u,
      value: "B$$1",
    },
  ])("refuses one with $name", async ({ pattern, value }) => {
    const stored = (await hash("x")).replace(pattern, value);
    expect(await verifyPassword("x", stored, config)).toEqual({
      result: "refused",
    });
  });

  it("refuses one costing more CPU than this server allows", async () => {
    const stored = (await hash("x")).replace(/p=\d+/u, "p=99");
    const work = 99 * 2 ** passwordCost.log2N;

    expect(await verifyPassword("x", stored, config)).toEqual({
      result: "refused",
    });
    expect(logError).toHaveBeenCalledWith(
      `a stored password hash is too costly to check: N times p ${work} is over ${passwordCost.maxWork}`,
    );
  });

  it("refuses one above this server's cost, hashing only the dummy", async () => {
    // 2^30 would take minutes: a quick answer proves it was never hashed.
    const stored = forgeHash(await hash("x"), 30);
    const started = performance.now();

    expect(await verifyPassword("x", stored, config)).toEqual({
      result: "refused",
    });
    expect(performance.now() - started).toBeLessThan(5000);
    const limit = `log2(N) 30 is over ${passwordCost.maxLog2N}`;
    expect(logError).toHaveBeenCalledWith(
      `a stored password hash is too costly to check: ${limit}`,
    );
  });
});
