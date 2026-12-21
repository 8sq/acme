import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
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
