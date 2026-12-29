import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as build from "virtual:react-router/server-build";
import worker from "./worker.ts";

vi.mock("virtual:react-router/server-build", () => {
  const echoBody = async ({ request }: { request: Request }) => {
    return new Response(await request.text());
  };
  return {
    entry: { module: {} },
    routes: {
      echo: {
        id: "echo",
        path: "echo",
        module: { action: echoBody, loader: () => new Response("page") },
      },
      health: {
        id: "health",
        path: "_health",
        module: { loader: () => new Response("pass") },
      },
    },
    assets: { routes: {}, version: "1" },
    basename: "/",
    future: {},
    ssr: true,
    unstable_apiOnly: false,
    prerender: [],
    routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
  };
});

const sendToWorker = (path: string, init?: RequestInit) => {
  const request = new Request(`https://app.example${path}`, init);
  return worker.fetch(request, env as { ASSETS: Fetcher });
};

const fetchWorker = async (path: string, init?: RequestInit) => {
  return (await sendToWorker(path, init)).text();
};

const bindings = env as Record<string, unknown>;

describe("the worker on listed hosts", () => {
  // Fresh each time: the list is read once per isolate.
  const loadWorker = async (allowedHosts: unknown) => {
    bindings.ALLOWED_HOSTS = allowedHosts;
    vi.resetModules();
    const { default: fresh } = await import("./worker.ts");
    return async (url: string, init?: RequestInit) => {
      const gatedEnv = { ...env, BASIC_AUTH: "admin:secret" };
      const request = new Request(url, init);
      return fresh.fetch(request, gatedEnv as unknown as { ASSETS: Fetcher });
    };
  };

  afterEach(() => {
    delete bindings.ALLOWED_HOSTS;
    vi.restoreAllMocks();
  });

  it.each(["app.example", "b.example, app.example:443"])(
    "answers on a host in %j",
    async (list) => {
      const send = await loadWorker(list);
      const Authorization = `Basic ${btoa("admin:secret")}`;
      const init = { method: "POST", body: "a", headers: { Authorization } };

      expect((await send("https://app.example/echo")).status).toBe(401);
      expect(await (await send("https://app.example/echo", init)).text()).toBe(
        "a",
      );
    },
  );

  it.each([undefined, "", "*"])("answers on any host for %j", async (list) => {
    const send = await loadWorker(list);

    expect((await send("https://any.example./echo")).status).toBe(401);
  });

  it.each([
    "https://evil.example/echo",
    "https://evil.example/logo.svg",
    "https://app.example:8443/echo",
    "https://app.example./echo",
    "https://evil.example/_health/",
  ])("refuses %s before the staging auth and assets", async (url) => {
    const send = await loadWorker("app.example");
    const response = await send(url);

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Bad request");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
  });

  it("goes by the URL, not the Host header", async () => {
    const send = await loadWorker("app.example");
    const headers = { Host: "app.example" };

    expect((await send("https://evil.example/echo", { headers })).status).toBe(
      400,
    );
  });

  it("lets only a health probe through on another host", async () => {
    const send = await loadWorker("app.example");
    const url = "https://evil.example/_health";

    expect((await send(url)).status).toBe(200);
    expect((await send(url, { method: "HEAD" })).status).toBe(200);
    expect((await send(url, { method: "POST" })).status).toBe(400);
  });

  it.each(["https://app.example", "app.example,", ["app.example"]])(
    "answers 503 with the invalid list %j, logged once",
    async (list) => {
      const error = vi.spyOn(console, "error").mockReturnValue();
      const send = await loadWorker(list);
      const response = await send("https://app.example/echo");
      const { checkAllowedHosts } = await import("./request.ts");

      expect(response.status).toBe(503);
      expect(await response.text()).toBe("Service unavailable");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
      expect((await send("https://app.example/logo.svg")).status).toBe(503);
      expect((await send("https://app.example/_health")).status).toBe(200);
      expect(checkAllowedHosts).toThrow("ALLOWED_HOSTS is invalid");
      expect(error).toHaveBeenCalledOnce();
    },
  );

  it("passes the health check with a valid list", async () => {
    await loadWorker("app.example");
    const { checkAllowedHosts } = await import("./request.ts");

    expect(checkAllowedHosts).not.toThrow();
  });
});

describe("the worker", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "gives the app the body of a %s",
    async (method) => {
      const body = "name=Ada";
      expect(await fetchWorker("/echo", { method, body })).toBe("name=Ada");
    },
  );

  it("serves an asset, and the app where there is none", async () => {
    expect(await fetchWorker("/logo.svg")).toBe("logo");
    expect(await fetchWorker("/echo")).toBe("page");
  });

  // vitest.config.ts skips "/echo" in the default rate limit.
  it("fails every request while a skipped pattern has no route", async () => {
    const { routes } = build as { routes: Record<string, { path: string }> };
    const echo = routes.echo ?? { path: "" };
    echo.path = "renamed";
    const sent = sendToWorker("/renamed", { method: "POST" }).finally(() => {
      echo.path = "echo";
    });
    const message = 'rate limit "default" skips "/echo", which no route has';

    await expect(sent).rejects.toThrow(message);
    expect(await fetchWorker("/echo")).toBe("page");
  });
});
