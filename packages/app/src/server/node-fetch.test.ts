import type { ServerBuild } from "react-router";
import { describe, expect, it } from "vitest";
import { createNodeFetch } from "./node-fetch.ts";

const createBuild = (routes: Record<string, object>) => {
  return { routes } as unknown as ServerBuild;
};

// The test config's default budget skips "/hooks/*".
describe("createNodeFetch", () => {
  it("starts when every skipped pattern has a route", () => {
    const build = createBuild({
      root: { id: "root", path: "" },
      hooks: { id: "hooks", path: "hooks/*", parentId: "root" },
    });

    expect(() => createNodeFetch(build)).not.toThrow();
  });

  it("refuses to start when a skipped pattern has no route", () => {
    const build = createBuild({ root: { id: "root", path: "" } });

    expect(() => createNodeFetch(build)).toThrow(
      'rate limit "default" skips "/hooks/*", which no route has',
    );
  });
});
