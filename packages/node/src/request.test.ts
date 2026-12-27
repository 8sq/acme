import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const proxy = "10.0.0.1";
let warn = vi.spyOn(console, "warn");

const setUp = () => {
  vi.stubGlobal("__ACME_DEV_SERVER__", false);
  vi.stubEnv("ALLOWED_HOSTS", "");
  vi.stubEnv("TRUSTED_PROXIES", proxy);
  warn = vi.spyOn(console, "warn").mockReturnValue();
};

const restore = () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

// Fresh each time: the module reads the env, and warns, once per process.
const load = async () => {
  vi.resetModules();
  const { receiveRequest } = await import("./request.ts");
  return receiveRequest;
};

interface Sent {
  host?: string | null;
  target?: string;
  peer?: string;
  proto?: string;
}

// Joins the header and target as node-fetch-server does.
const createRequest = ({ host = "a.test", target = "/", proto }: Sent) => {
  const headers = new Headers();
  if (host !== null) headers.set("Host", host);
  if (proto !== undefined) headers.set("X-Forwarded-Proto", proto);
  return new Request(`http://${host ?? "localhost"}${target}`, { headers });
};

const getResult = (received: Request | Response) => {
  return received instanceof Response ? received.status : received.url;
};

describe("the host", () => {
  beforeEach(setUp);
  afterEach(restore);

  it.each([
    { host: "a.test", url: "http://a.test/x?y=1" },
    { host: "A.Test:3000", url: "http://a.test:3000/x?y=1" },
    { host: "a.test:80", url: "http://a.test/x?y=1" },
    { host: "a.test.", url: "http://a.test./x?y=1" },
    { host: "[::1]:3000", url: "http://[::1]:3000/x?y=1" },
    { host: "xn--bcher-kva.test", url: "http://xn--bcher-kva.test/x?y=1" },
  ])("$host makes the URL on any host", async ({ host, url }) => {
    const receive = await load();
    expect(getResult(receive(createRequest({ host, target: "/x?y=1" })))).toBe(
      url,
    );
  });

  it.each([
    { name: "no header", host: null, target: "/" },
    { name: "an empty header, the path as host", host: "", target: "/a.test" },
    { name: "a path", host: "a.test/foo?", target: "/" },
    { name: "an empty port", host: "a.test:", target: "/" },
    { name: "port 0", host: "a.test:0", target: "/" },
    { name: "an escape", host: "a%2Etest", target: "/" },
    { name: "an underscore", host: "a_b.test", target: "/" },
    { name: "an absolute target", host: "a.test", target: "http://b.test/" },
  ])("is refused with $name", async ({ host, target }) => {
    const receive = await load();
    const probe = target.endsWith("/") ? `${target}_health` : target;

    expect(getResult(receive(createRequest({ host, target })))).toBe(400);
    expect(getResult(receive(createRequest({ host, target: probe })))).toBe(
      400,
    );
  });

  // `new Request()` throws on these URLs: node-fetch-server gets no further.
  it.each(["a.test@evil.test", "a.test:99999", "[::1", "999.1.1.1"])(
    "is refused as %s, whatever the URL",
    async (host) => {
      const receive = await load();
      const request = new Request("http://a.test/", {
        headers: { Host: host },
      });

      expect(getResult(receive(request))).toBe(400);
    },
  );

  it("is refused when the URL has another", async () => {
    const receive = await load();
    const headers = { Host: "a.test" };
    const request = new Request("http://b.test/", { headers });

    expect(getResult(receive(request))).toBe(400);
  });

  it("must be listed, under the settled scheme", async () => {
    vi.stubEnv("ALLOWED_HOSTS", "a.test:443, b.test");
    const receive = await load();
    const get = (host: string, proto?: string) => {
      return getResult(receive(createRequest({ host, proto }), proxy));
    };

    expect(get("a.test", "https")).toBe("https://a.test/");
    expect(get("a.test", "http")).toBe(400);
    expect(get("b.test", "http")).toBe("http://b.test/");
    expect(get("b.test:80", "https")).toBe(400);
    expect(get("b.test.", "https")).toBe(400);
    expect(get("c.test", "https")).toBe(400);
  });

  it("may be any for the health check alone", async () => {
    vi.stubEnv("ALLOWED_HOSTS", "a.test");
    const receive = await load();
    const get = (target: string) => {
      return getResult(receive(createRequest({ host: "localhost", target })));
    };

    expect(get("/_health?full")).toBe("http://localhost/_health?full");
    expect(get("/_health/")).toBe(400);
  });

  it("ignores X-Forwarded-Host, even from a trusted proxy", async () => {
    const receive = await load();
    const request = createRequest({ proto: "https" });
    request.headers.set("X-Forwarded-Host", "evil.test");

    expect(getResult(receive(request, proxy))).toBe("https://a.test/");
  });

  it("stops the import on an invalid list, but not in the dev server", async () => {
    vi.stubEnv("ALLOWED_HOSTS", "https://a.test");
    await expect(load()).rejects.toThrow('not "https://a.test"');

    vi.stubGlobal("__ACME_DEV_SERVER__", true);
    await expect(load()).resolves.toBeTypeOf("function");
  });
});

describe("the scheme", () => {
  beforeEach(setUp);
  afterEach(restore);

  it.each([
    { proto: "https", want: "https://a.test/" },
    { proto: "HTTPS", want: "https://a.test/" },
    { proto: "http", want: "http://a.test/" },
    { proto: "http, https", want: "https://a.test/" },
    { proto: "https ,http", want: "http://a.test/" },
  ])("is $want for $proto from a trusted proxy", async ({ proto, want }) => {
    const receive = await load();

    expect(getResult(receive(createRequest({ proto }), proxy))).toBe(want);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps an explicit port 80 on https", async () => {
    const receive = await load();
    const request = createRequest({ host: "a.test:80", proto: "https" });

    expect(getResult(receive(request, proxy))).toBe("https://a.test:80/");
  });

  it.each(["https,", "", "wss", "https:", '"https"'])(
    "is the connection's for %j, warning once",
    async (proto) => {
      const receive = await load();
      const results = [1, 2].map(() => {
        return getResult(receive(createRequest({ proto }), proxy));
      });

      expect(results).toEqual(["http://a.test/", "http://a.test/"]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "a trusted proxy sent an X-Forwarded-Proto that is not http or https",
      );
    },
  );

  it("is the connection's without the header, warning once", async () => {
    const receive = await load();
    receive(createRequest({}), proxy);

    expect(getResult(receive(createRequest({}), proxy))).toBe("http://a.test/");
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "a trusted proxy sent no X-Forwarded-Proto: HTTPS page forms answer 400",
    );
  });

  it.each(["172.17.0.1", "127.0.0.1", "::1", "::ffff:192.168.0.2"])(
    "is the connection's from an untrusted %s, warning once",
    async (peer) => {
      const receive = await load();
      const request = { proto: "https" };
      receive(createRequest(request), peer);

      expect(getResult(receive(createRequest(request), peer))).toBe(
        "http://a.test/",
      );
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `X-Forwarded-Proto came from ${peer}, a proxy probably missing from TRUSTED_PROXIES: HTTPS page forms answer 400`,
      );
    },
  );

  it.each([
    { name: "a public peer", peer: "203.0.113.9" },
    { name: "a closed connection", peer: "" },
  ])("is the connection's from $name, silently", async ({ peer }) => {
    const receive = await load();
    const request = createRequest({ proto: "https" });

    expect(getResult(receive(request, peer))).toBe("http://a.test/");
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("the rewritten request", () => {
  beforeEach(setUp);
  afterEach(restore);

  const receivePost = async (init: RequestInit) => {
    const receive = await load();
    const headers = { Host: "a.test", "X-Forwarded-Proto": "https" };
    const request = new Request("http://a.test//x?y", {
      method: "POST",
      headers: { ...headers, "X-Kept": "yes" },
      duplex: "half",
      ...init,
    });
    const received = receive(request, proxy);
    if (received instanceof Response) throw new Error("refused");

    return received;
  };

  it("keeps the method, headers and target", async () => {
    const received = await receivePost({ body: "name=Yugi" });

    expect(received.method).toBe("POST");
    expect(received.url).toBe("https://a.test//x?y");
    expect(received.headers.get("X-Kept")).toBe("yes");
    expect(await received.text()).toBe("name=Yugi");
  });

  it("streams the body as it arrives", async () => {
    const { readable, writable } = new TransformStream<Uint8Array>();
    const { body } = await receivePost({ body: readable });
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const writer = writable.getWriter();
    for (const chunk of [new Uint8Array([1]), new Uint8Array([2])]) {
      const written = writer.write(chunk);
      // oxlint-disable-next-line no-await-in-loop -- one chunk at a time
      expect((await reader.read()).value).toEqual(chunk);
      // oxlint-disable-next-line no-await-in-loop
      await written;
    }
  });

  it("aborts with the original, for the same reason", async () => {
    const controller = new AbortController();
    const { signal } = await receivePost({ signal: controller.signal });
    const reason = new Error("closed");
    expect(signal.aborted).toBe(false);
    controller.abort(reason);

    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(reason);
  });
});

describe("the hosts parser", () => {
  // target-cloudflare.yml pipes the file to node: an import would fail there.
  it("runs alone from stdin, as the deploy checks do", () => {
    const file = path.join(import.meta.dirname, "../../shared/src/hosts.ts");
    const check = 'console.log(parseAllowedHosts("a.test:81")[0].port);';
    const input = `${readFileSync(file, "utf8")}\n${check}`;
    const flags = ["--permission", "--input-type=module-typescript", "-"];
    const run = spawnSync(process.execPath, flags, { input, encoding: "utf8" });

    expect(run).toMatchObject({ status: 0, stdout: "81\n" });
  });
});
