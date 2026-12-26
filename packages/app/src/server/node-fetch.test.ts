import type { ServerBuild } from "react-router";
import { describe, expect, it } from "vitest";
import { defineRoutes } from "../router/index.ts";
import { createNodeFetch } from "./node-fetch.ts";

const createBuild = (routes: Record<string, object>) => {
  return { routes } as unknown as ServerBuild;
};

const client = { address: "203.0.113.9" };

describe("a request", () => {
  const routes = {
    hooks: {
      id: "hooks",
      path: "hooks/*",
      module: { loader: ({ request }: { request: Request }) => request.url },
    },
  };
  const build = {
    ...createBuild(routes),
    entry: { module: {} },
    assets: { routes: {}, version: "1" },
    basename: "/",
    future: {},
    ssr: true,
    prerender: [],
    routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
  } as unknown as ServerBuild;

  it("reaches the app when its URL has its own host", async () => {
    const send = createNodeFetch(build);
    const headers = { Host: "A.test:80" };
    const request = new Request("http://a.test/hooks/x", { headers });
    const response = await send(request, client);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("http://a.test/hooks/x");
  });

  it("is refused when its URL has another host", async () => {
    const send = createNodeFetch(build);
    const headers = { Host: "a.test" };
    const request = new Request("http://b.test/hooks/x", { headers });

    expect((await send(request, client)).status).toBe(400);
  });
});

// The test config's default budget skips "/hooks/*".
describe("createNodeFetch", () => {
  it("starts when every skipped pattern has a route", () => {
    const build = createBuild({
      root: { id: "root", path: "" },
      hooks: { id: "hooks", path: "hooks/*", parentId: "root" },
    });

    expect(() => createNodeFetch(build)).not.toThrow();
  });

  it("starts with acme's own routes", () => {
    const hooks = { id: "hooks", path: "hooks/*", file: "hooks.ts" };
    const routes: Record<string, object> = {};
    for (const route of defineRoutes([hooks])) routes[route.id ?? ""] = route;
    const build = createBuild(routes);

    expect(() => createNodeFetch(build)).not.toThrow();
  });

  it("refuses to start when a skipped pattern has no route", () => {
    const build = createBuild({ root: { id: "root", path: "" } });

    expect(() => createNodeFetch(build)).toThrow(
      'rate limit "default" skips "/hooks/*", which no route has',
    );
  });
});
