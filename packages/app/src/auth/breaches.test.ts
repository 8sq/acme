import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { isBreached } from "./breaches.server.ts";

// SHA-1 of "password": 5BAA6 1E4C9B93F3F0682250B6CF8331B7EE68FD8.
const suffix = "1E4C9B93F3F0682250B6CF8331B7EE68FD8";

const stubAnswer = (body: string, status = 200) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response(body, { status }))),
  );
};

describe("the breached password check", () => {
  let logError: MockInstance<typeof console.error>;

  beforeEach(() => {
    logError = vi.spyOn(console, "error").mockReturnValue();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("finds a listed password, asking for its range with padding", async () => {
    stubAnswer(`0018A45C4D1DEF81644B54AB7F969B88D65:1\r\n${suffix}:10434004`);

    expect(await isBreached("password")).toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.pwnedpasswords.com/range/5BAA6",
      expect.objectContaining({
        headers: {
          "Add-Padding": "true",
          "User-Agent": "password-breach-check",
        },
      }),
    );
  });

  it.each([
    {
      name: "an unlisted password",
      body: "0018A45C4D1DEF81644B54AB7F969B88D65:1",
    },
    { name: "a padding line", body: `${suffix}:0` },
  ])("passes $name", async ({ body }) => {
    stubAnswer(body);
    expect(await isBreached("password")).toBe(false);
  });

  it("passes, logged, when the service fails", async () => {
    stubAnswer(`${suffix}:3`, 503);

    expect(await isBreached("password")).toBe(false);
    expect(logError).toHaveBeenCalledOnce();
  });

  it("passes, logged, when the network fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("down"))),
    );

    expect(await isBreached("password")).toBe(false);
    expect(logError).toHaveBeenCalledOnce();
  });

  it("passes, logged, after 2 s without an answer", async () => {
    vi.useFakeTimers();
    const waitForAbort = (_url: string, { signal }: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      signal?.addEventListener("abort", () => {
        reject(signal.reason);
      });
      return promise;
    };
    vi.stubGlobal("fetch", vi.fn(waitForAbort));
    const result = isBreached("password");
    await vi.advanceTimersByTimeAsync(1999);
    expect(logError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(await result).toBe(false);
    expect(logError).toHaveBeenCalledOnce();
  });
});
