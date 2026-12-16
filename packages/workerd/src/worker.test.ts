import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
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

const fetchWorker = async (path: string, init?: RequestInit) => {
  const request = new Request(`https://app.example${path}`, init);
  const response = await worker.fetch(request, env as { ASSETS: Fetcher });
  return response.text();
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
});
