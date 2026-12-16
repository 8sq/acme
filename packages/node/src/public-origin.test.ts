import { describe, expect, it } from "vitest";
import { parsePublicOrigin } from "./public-origin.ts";

describe("parsePublicOrigin", () => {
  it.each([
    { value: undefined, origin: null },
    { value: "", origin: null },
    { value: "https://ygoma.test", origin: "https://ygoma.test" },
    { value: "https://ygoma.test/", origin: "https://ygoma.test" },
    { value: "https://ygoma.test:8443", origin: "https://ygoma.test:8443" },
    { value: "http://localhost:3000", origin: "http://localhost:3000" },
    { value: "http://[::1]:3000", origin: "http://[::1]:3000" },
  ])("reads $value as $origin", ({ value, origin }) => {
    expect(parsePublicOrigin(value)).toBe(origin);
  });

  it.each([
    "ygoma.test",
    "//ygoma.test",
    "null",
    " ",
    " https://ygoma.test",
    "ftp://ygoma.test",
    "file:///",
    "blob:https://ygoma.test",
    "https://ygoma.test//",
    "https://ygoma.test/app",
    "https://ygoma.test?a",
    "https://ygoma.test#a",
    "https://user:password@ygoma.test",
    "https://ygoma.test:443",
    "https://Ygoma.test",
    "https://*.ygoma.test",
    "https://**",
    "https://a.test,https://b.test",
  ])("refuses %j", (value) => {
    expect(() => parsePublicOrigin(value)).toThrow("PUBLIC_ORIGIN must be");
  });
});
