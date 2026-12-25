import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Module = typeof import("./client-address.ts");

let parseTrustedProxies: Module["parseTrustedProxies"];
let resolveClientAddress: Module["resolveClientAddress"];
let warn = vi.spyOn(console, "warn");

// Fresh each time: the module warns once per process.
const loadModule = async () => {
  vi.resetModules();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  ({ parseTrustedProxies, resolveClientAddress } =
    await import("./client-address.ts"));
};

const resolve = (
  peer: string,
  forwardedFor: string | null,
  trusted = "10.0.0.0/8",
) => {
  return resolveClientAddress(peer, forwardedFor, parseTrustedProxies(trusted));
};

describe("parseTrustedProxies", () => {
  beforeEach(loadModule);

  afterEach(() => {
    warn.mockRestore();
  });

  it.each([
    "nonsense/8",
    "10.0.0.0/999",
    "10.0.0.0/33",
    "fc00::/129",
    "10.0.0.0/",
    "10.0.0.0/ ",
    "10.0.0.0/+8",
    "10.0.0.0/0x8",
    "10.0.0.0/8/8",
    "10.0.0.1:80",
    "[fc00::]/7",
    "fe80::%eth0/10",
    "::ffff:10.0.0.0/104",
    "unix",
    "10.0.0.0/8, unix",
    "10.0.0.0/8,",
    "10.0.0.0/8,,fc00::/7",
  ])("refuses %j", (value) => {
    expect(() => parseTrustedProxies(value)).toThrow(
      "TRUSTED_PROXIES needs comma-separated CIDRs, not",
    );
  });

  it.each(["0.0.0.0/0", "::/0"])(
    "refuses %s, which trusts everyone",
    (value) => {
      expect(() => parseTrustedProxies(value)).toThrow(
        `TRUSTED_PROXIES must not trust every address: ${value}`,
      );
    },
  );

  it.each([undefined, "", " "])("trusts no proxy for %j", (value) => {
    const trusted = parseTrustedProxies(value);

    expect(resolveClientAddress("10.0.0.2", "203.0.113.7", trusted)).toBe(
      "10.0.0.2",
    );
  });

  it("bounds ranges by prefix, and a bare address by itself", () => {
    const trusted = "172.16.0.0/12, 10.0.0.1 ,fd00::/8,2001:db8::1";

    expect(resolve("172.31.0.1", "203.0.113.7", trusted)).toBe("203.0.113.7");
    expect(resolve("172.32.0.1", "203.0.113.7", trusted)).toBe("172.32.0.1");
    expect(resolve("10.0.0.1", "203.0.113.7", trusted)).toBe("203.0.113.7");
    expect(resolve("10.0.0.2", "203.0.113.7", trusted)).toBe("10.0.0.2");
    expect(resolve("fd12::1", "203.0.113.7", trusted)).toBe("203.0.113.7");
    expect(resolve("2001:db8::1", "203.0.113.7", trusted)).toBe("203.0.113.7");
    expect(resolve("2001:db8::2", "203.0.113.7", trusted)).toBe(
      "2001:db8:0:0::/64",
    );
  });
});

describe("resolveClientAddress", () => {
  beforeEach(loadModule);

  afterEach(() => {
    warn.mockRestore();
  });

  it("ignores the header of a peer it does not trust", () => {
    expect(resolve("203.0.113.7", "9.9.9.9")).toBe("203.0.113.7");
    expect(resolve("203.0.113.7", null)).toBe("203.0.113.7");
  });

  it("takes the hop a trusted peer adds", () => {
    expect(resolve("10.0.0.2", "203.0.113.7")).toBe("203.0.113.7");
    expect(resolve("10.0.0.2", " 203.0.113.7:4711 ")).toBe("203.0.113.7");
  });

  it("walks a chain of trusted proxies from the right", () => {
    expect(resolve("10.0.0.2", "9.9.9.9, 203.0.113.7, 10.0.0.1")).toBe(
      "203.0.113.7",
    );
  });

  it("never walks past a forged hop that looks trusted", () => {
    const chain = "9.9.9.9, 10.0.0.99, 203.0.113.7, 10.0.0.1";

    expect(resolve("10.0.0.2", chain)).toBe("203.0.113.7");
  });

  it("falls back to the peer when every hop is trusted", () => {
    expect(resolve("10.0.0.2", "10.0.0.5, 10.0.0.1")).toBe("10.0.0.2");
  });

  it("counts a trusted peer without a usable header as unknown", () => {
    const results = [
      resolve("10.0.0.2", null),
      resolve("10.0.0.2", ""),
      resolve("10.0.0.2", " , "),
      resolve("10.0.0.2", "203.0.113.7, unknown"),
      resolve("10.0.0.2", "_hidden, 10.0.0.1"),
      resolve("10.0.0.2", "203.0.113.7,,10.0.0.1"),
    ];

    expect(results).toEqual(Array.from({ length: 6 }, () => "unknown"));
  });

  it("logs each cause of an unknown client once", () => {
    for (let round = 0; round < 2; round += 1) {
      resolve("", null);
      resolve("10.0.0.2", null);
      resolve("10.0.0.2", "junk");
      resolve("junk", null);
    }

    const causes = [
      "requests whose connection already closed",
      "requests from a trusted proxy without X-Forwarded-For",
      "X-Forwarded-For hops that are not addresses",
      "peers that are not addresses",
    ];
    expect(warn.mock.calls).toEqual(
      causes.map((cause) => [
        `rate limits count ${cause} as one client, "unknown"`,
      ]),
    );
  });

  it("matches IPv4 ranges for IPv4-mapped peers and hops", () => {
    expect(resolve("::ffff:10.0.0.2", "::ffff:203.0.113.7")).toBe(
      "203.0.113.7",
    );
    expect(resolve("::ffff:a00:2", "[::ffff:cb00:7107]:80")).toBe(
      "203.0.113.7",
    );
  });

  it("holds both families, as a dual-stack proxy needs", () => {
    const trusted = "10.0.0.0/8, fc00::/7";

    expect(resolve("fd00::1", "203.0.113.7", trusted)).toBe("203.0.113.7");
    expect(resolve("10.0.0.2", "[2001:db8:1:2::9]:443", trusted)).toBe(
      "2001:db8:1:2::/64",
    );
    expect(resolve("10.0.0.1", "fd00::5, 10.0.0.3", trusted)).toBe("10.0.0.1");
  });

  it("counts IPv6 clients by their /64", () => {
    const keys = [
      "2001:db8:1:2::1",
      "2001:DB8:1:2:abcd::9",
      "2001:db8:1:2:0:0:0:ffff",
    ];

    expect(keys.map((peer) => resolve(peer, null))).toEqual([
      "2001:db8:1:2::/64",
      "2001:db8:1:2::/64",
      "2001:db8:1:2::/64",
    ]);
    expect(resolve("2001:db8:1:3::1", null)).toBe("2001:db8:1:3::/64");
  });

  it("drops a link-local peer's zone", () => {
    expect(resolve("fe80::1%eth0", null)).toBe("fe80:0:0:0::/64");
  });

  it("never trusts the header of a connection already closed", () => {
    expect(resolve("", "203.0.113.7")).toBe("unknown");
    expect(resolve("", "203.0.113.7, 10.0.0.1")).toBe("unknown");
    expect(resolve("", "203.0.113.7", "")).toBe("unknown");
    expect(resolve("", "not-an-ip")).toBe("unknown");
    expect(resolve("", null)).toBe("unknown");
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'rate limits count requests whose connection already closed as one client, "unknown"',
    );
  });

  it("warns once of a private peer sending X-Forwarded-For", () => {
    const results = [
      resolve("172.17.0.1", "203.0.113.7", ""),
      resolve("127.0.0.1", "203.0.113.7", ""),
      resolve("::1", "203.0.113.7", ""),
    ];

    expect(results).toEqual(["172.17.0.1", "127.0.0.1", "0:0:0:0::/64"]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "X-Forwarded-For came from 172.17.0.1, a proxy probably missing from TRUSTED_PROXIES",
    );
  });

  it("never warns of a public peer, or a private one without the header", () => {
    resolve("203.0.113.9", "198.51.100.1", "");
    resolve("192.168.1.10", null, "");

    expect(warn).not.toHaveBeenCalled();
  });
});
