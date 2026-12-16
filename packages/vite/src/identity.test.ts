import { execFileSync } from "node:child_process";
import path from "node:path";
import { createRequestHandler, type ServerBuild } from "react-router";
import { describe, expect, it } from "vitest";

const packagePath = path.join(import.meta.dirname, "..");
const fixturePath = path.join(packagePath, "fixtures/session-cookie");
const reactRouterPath = path.join(
  packagePath,
  "node_modules/.bin/react-router",
);

describe("a build with NODE_ENV=development", () => {
  it("sends the secure session cookie", async () => {
    execFileSync(reactRouterPath, ["build"], {
      cwd: fixturePath,
      env: { ...process.env, NODE_ENV: "development" },
      stdio: "pipe",
    });
    const buildPath = path.join(fixturePath, "build/server/index.js");
    const build = (await import(buildPath)) as ServerBuild;
    const handleRequest = createRequestHandler(build, "production");
    const request = new Request("https://app.example/sign-out", {
      method: "POST",
    });
    const response = await handleRequest(request);

    expect(response.headers.getSetCookie()).toEqual([
      "__Host-session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; Secure",
    ]);
  }, 60_000);
});
