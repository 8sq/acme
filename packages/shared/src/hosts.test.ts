import { describe, expect, it } from "vitest";
import { checkHost, parseAllowedHosts, refuseHost } from "./hosts.ts";

const getStatus = (list: string, address: string, method = "GET") => {
  const url = new URL(address);
  return checkHost(parseAllowedHosts(list), method, url)?.status ?? "allowed";
};

describe("parseAllowedHosts", () => {
  it.each([undefined, "", " ", "*", " * "])(
    "allows any host for %j",
    (value) => {
      expect(parseAllowedHosts(value)).toBeNull();
    },
  );

  it.each([
    { entry: "A.Test", hostname: "a.test", port: null },
    { entry: "a.test:80", hostname: "a.test", port: 80 },
    { entry: "a.test:443", hostname: "a.test", port: 443 },
    { entry: "a.test:08443", hostname: "a.test", port: 8443 },
    { entry: "Bücher.test", hostname: "xn--bcher-kva.test", port: null },
    { entry: "xn--bcher-kva.test", hostname: "xn--bcher-kva.test", port: null },
    { entry: "localhost:3000", hostname: "localhost", port: 3000 },
    { entry: "10.0.0.1", hostname: "10.0.0.1", port: null },
    { entry: "[::1]", hostname: "[::1]", port: null },
    { entry: "[2001:DB8:0::1]:81", hostname: "[2001:db8::1]", port: 81 },
  ])("reads $entry", ({ entry, hostname, port }) => {
    expect(parseAllowedHosts(` ${entry} `)).toEqual([{ hostname, port }]);
  });

  it.each([
    "https://a.test",
    "a.test/",
    "a.test/app",
    "a.test?b",
    "a.test#b",
    "a.test\\b",
    "user@a.test",
    "user:pass@a.test",
    "*.a.test",
    "＊.a.test",
    ".a.test",
    "a.test.",
    "a..test",
    "a test",
    "a%2Etest",
    "a_b.test",
    "a.test:",
    "a.test:0",
    "a.test:65536",
    "a.test:99999",
    "a.test:http",
    "::1",
    "[::1",
    "[a.test]",
    "[fe80::1%eth0]",
    "999.1.1.1",
    ",",
    "a.test,",
    "a.test,,b.test",
    "*,a.test",
    "a.test, *",
  ])("refuses %j", (value) => {
    expect(() => parseAllowedHosts(value)).toThrow(
      "ALLOWED_HOSTS needs comma-separated hosts",
    );
  });

  it("names the entry at fault", () => {
    expect(() => parseAllowedHosts("a.test, https://b.test")).toThrow(
      'not "https://b.test"',
    );
  });

  it("refuses a Worker var holding JSON", () => {
    expect(() => parseAllowedHosts(["a.test"])).toThrow("must be a string");
  });
});

describe("checkHost", () => {
  it.each([
    { list: "a.test", url: "https://a.test/" },
    { list: "a.test", url: "http://a.test/" },
    { list: "a.test:443", url: "https://a.test/" },
    { list: "a.test:80", url: "http://a.test/" },
    { list: "b.test, a.test:8443", url: "https://a.test:8443/" },
    { list: "Bücher.test", url: "https://xn--bcher-kva.test/" },
    { list: "[0:0::1]", url: "http://[::1]/" },
    { list: "*", url: "https://a.test.:8443/" },
    { list: "", url: "https://evil.test/" },
  ])("lets $url through $list", ({ list, url }) => {
    expect(getStatus(list, url)).toBe("allowed");
  });

  it.each([
    { list: "a.test", url: "https://evil.test/" },
    { list: "a.test", url: "https://b.a.test/" },
    { list: "a.test", url: "https://a.test./" },
    { list: "a.test", url: "https://a.test:8443/" },
    { list: "a.test", url: "https://a.test:80/" },
    { list: "a.test:443", url: "http://a.test/" },
    { list: "a.test:8443", url: "https://a.test/" },
  ])("refuses $url on $list", ({ list, url }) => {
    expect(getStatus(list, url)).toBe(400);
  });

  it.each([
    { method: "GET", path: "/_health", status: "allowed" },
    { method: "HEAD", path: "/_health?full", status: "allowed" },
    { method: "POST", path: "/_health", status: 400 },
    { method: "OPTIONS", path: "/_health", status: 400 },
    { method: "GET", path: "/_health/", status: 400 },
    { method: "GET", path: "/_Health", status: 400 },
    { method: "GET", path: "//_health", status: 400 },
    { method: "GET", path: "/_health.data", status: 400 },
  ])("gives $status to $method $path from another host", (probe) => {
    const url = `http://10.0.0.9:3000${probe.path}`;
    expect(getStatus("a.test", url, probe.method)).toBe(probe.status);
  });

  it("answers with a page that is never cached or indexed", async () => {
    const response = refuseHost();

    expect(await response.text()).toBe("Bad request");
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "x-robots-tag": "noindex",
    });
  });
});
