import { describe, expect, it } from "vitest";
import { formatAddress, getAddressKey, parseHop, parseIp } from "./address.ts";

const key = (text: string) => {
  const address = parseHop(text);
  return address && getAddressKey(address);
};

describe("parseIp", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["0.0.0.0", "0.0.0.0"],
    ["2001:db8::1", "2001:db8:0:0:0:0:0:1"],
    ["2001:DB8::1", "2001:db8:0:0:0:0:0:1"],
    ["::", "0:0:0:0:0:0:0:0"],
    ["::1", "0:0:0:0:0:0:0:1"],
    ["1::", "1:0:0:0:0:0:0:0"],
    ["1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7:8"],
    ["64:ff9b::192.0.2.1", "64:ff9b:0:0:0:0:c000:201"],
    ["::ffff:10.0.0.1", "10.0.0.1"],
    ["::FFFF:a00:1", "10.0.0.1"],
    ["0:0:0:0:0:ffff:10.0.0.1", "10.0.0.1"],
  ])("reads %s as %s", (text, formatted) => {
    const address = parseIp(text);

    expect(address && formatAddress(address)).toBe(formatted);
  });

  it.each([
    "",
    "unknown",
    "127.1",
    "010.0.0.1",
    "0x7f.0.0.1",
    "256.0.0.1",
    "1.2.3.4.5",
    "1.2.3.4:80",
    "1:2:3:4:5:6:7:8:9",
    "1:2:3:4:5:6:7::8",
    "1::2::3",
    "12345::",
    "::g",
    "::1.2.3",
    "fe80::1%eth0",
    "[::1]",
  ])("refuses %j", (text) => {
    expect(parseIp(text)).toBeNull();
  });
});

describe("parseHop", () => {
  it.each([
    ["203.0.113.7:8080", "203.0.113.7"],
    ["[2001:db8::1]", "2001:db8:0:0:0:0:0:1"],
    ["[2001:db8::1]:443", "2001:db8:0:0:0:0:0:1"],
    ["[::ffff:10.0.0.1]:443", "10.0.0.1"],
    ["fe80::1%eth0", "fe80:0:0:0:0:0:0:1"],
    ["[fe80::1%25eth0]:80", "fe80:0:0:0:0:0:0:1"],
  ])("reads %s as %s", (text, formatted) => {
    const address = parseHop(text);

    expect(address && formatAddress(address)).toBe(formatted);
  });

  it.each([
    "203.0.113.7:",
    "203.0.113.7:99999",
    "203.0.113.7:http",
    "[203.0.113.7]",
    "[2001:db8::1]:",
    "[2001:db8::1]x",
    "2001:db8::1]",
    "203.0.113.7%eth0",
    "_hidden",
  ])("refuses %j", (text) => {
    expect(parseHop(text)).toBeNull();
  });
});

describe("getAddressKey", () => {
  it("keys IPv4 on the whole address", () => {
    expect(key("203.0.113.7")).toBe("203.0.113.7");
    expect(key("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("keys IPv6 on its /64, whatever the spelling", () => {
    const keys = [
      "2001:db8:1:2::1",
      "2001:DB8:1:2:ffff::",
      "[2001:0db8:0001:0002::9]:80",
    ].map((text) => key(text));

    expect(new Set(keys)).toEqual(new Set(["2001:db8:1:2::/64"]));
    expect(key("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
  });
});
