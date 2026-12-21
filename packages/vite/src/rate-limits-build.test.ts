import { once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequestHandler, type ServerBuild } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFixture,
  post,
  waitUntilListening,
} from "../testing/fixture-server.ts";
import { getNamespaceId } from "./rate-limits.ts";

const { buildApp, fixturePath, startServer } = createFixture("rate-limits");
const servers: Awaited<ReturnType<typeof startServer>>[] = [];

const serve = async (env: object = {}) => {
  const server = await startServer(env);
  servers.push(server);
  await waitUntilListening(server);
  return server;
};

const postEach = async (
  port: number,
  url: string,
  forwardedFor: (string | null)[],
) => {
  const statuses: number[] = [];
  for (const hop of forwardedFor) {
    const headers: Record<string, string> =
      hop === null ? {} : { "X-Forwarded-For": hop };
    // oxlint-disable-next-line no-await-in-loop -- counted in order
    const { status } = await post(port, url, headers);
    statuses.push(status);
  }
  return statuses;
};

await buildApp();

describe("rate limits on a Node build", () => {
  afterEach(async () => {
    const closing = servers.map(async ({ child }) => {
      if (child.exitCode !== null || child.signalCode !== null) return;

      child.kill();
      await once(child, "close");
    });
    await Promise.all(closing);
    servers.length = 0;
  });

  it("count each client by the socket's address", async () => {
    const { port } = await serve();
    const statuses = await postEach(port, "/search", [null, null]);
    const refused = await post(port, "/search", {});

    expect(statuses).toEqual([200, 200]);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(refused.headers["cache-control"]).toContain("no-store");
  });

  it("ignore X-Forwarded-For from an untrusted peer, warning once", async () => {
    const { child, port, getOutput } = await serve();
    const hops = ["203.0.113.1", "203.0.113.2", "203.0.113.3"];
    const statuses = await postEach(port, "/search", hops);
    // The log can arrive after the responses: read it once the server closed.
    child.kill();
    await once(child, "close");
    const warning =
      "X-Forwarded-For came from 127.0.0.1, a proxy probably missing from TRUSTED_PROXIES";

    expect(statuses).toEqual([200, 200, 429]);
    expect(getOutput().split(warning)).toHaveLength(2);
  });

  it("count each client behind a trusted proxy apart", async () => {
    const { port } = await serve({ TRUSTED_PROXIES: "127.0.0.1, ::1" });
    const statuses = await postEach(port, "/search", [
      "203.0.113.1",
      "203.0.113.1",
      "203.0.113.1",
      "203.0.113.2",
      "9.9.9.9, 203.0.113.2",
      "203.0.113.2, 127.0.0.1",
    ]);

    expect(statuses).toEqual([200, 200, 429, 200, 200, 429]);
  });

  it("count a key the action picks, whoever sends it", async () => {
    const { port } = await serve({ TRUSTED_PROXIES: "127.0.0.1, ::1" });
    const statuses = await postEach(port, "/tournament", [
      "203.0.113.1",
      "203.0.113.2",
    ]);

    expect(statuses).toEqual([200, 429]);
  });

  it("stop the start on a malformed TRUSTED_PROXIES", async () => {
    const { child, getOutput } = await startServer({
      TRUSTED_PROXIES: "10.0.0.0/",
    });
    await once(child, "close");

    expect(child.exitCode).toBe(1);
    expect(getOutput()).toContain(
      'TRUSTED_PROXIES needs comma-separated CIDRs or unix, not "10.0.0.0/"',
    );
    expect(getOutput()).not.toContain("http://localhost:");
  });

  // As a server calling the build itself, not its `fetch`, would. The default
  // cap counts the post first.
  it("answer 503 without the socket's address, failing the health check", async () => {
    vi.stubEnv("TRUSTED_PROXIES", "");
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const buildPath = path.join(fixturePath, "build/server/index.js");
    const build = (await import(buildPath)) as ServerBuild;
    const handleRequest = createRequestHandler(build, "production");
    const url = "http://ygoma.test";
    const searched = await handleRequest(
      new Request(`${url}/search`, { method: "POST" }),
    );
    const health = await handleRequest(new Request(`${url}/_health?full`));

    expect(searched.status).toBe(503);
    expect(await health.json()).toMatchObject({
      status: "fail",
      checks: { rateLimit: "fail" },
    });
    expect(error).toHaveBeenCalledWith(
      'rate limit "default" found no client address',
    );
    vi.unstubAllEnvs();
    error.mockRestore();
  });
});

describe("rate limits in a workerd build", () => {
  it("bind each tier, ids and keys named after the Worker", async () => {
    const worker = "acme-fixture-rate-limits-pr-1";
    await buildApp({ BUILD_TARGET: "workerd", ACME_WORKER_NAME: worker });
    const configPath = path.join(fixturePath, "build/server/wrangler.json");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      ratelimits: { name: string; namespace_id: string; simple: object }[];
      vars: Record<string, string>;
    };
    const search = config.ratelimits.filter(({ name }) => {
      return /SEARCH|TOURNAMENT|SIGN_UP/u.test(name);
    });
    const id = (...parts: string[]) => getNamespaceId([worker, ...parts]);

    expect(config.vars).toEqual({ ACME_WORKER_NAME: worker });
    expect(search).toEqual([
      {
        name: "RATE_LIMIT_AUTH_SIGN_UP",
        namespace_id: id("auth-sign-up", "all", "3", "10"),
        simple: { limit: 3, period: 10 },
      },
      {
        name: "RATE_LIMIT_SEARCH_ANONYMOUS",
        namespace_id: id("search", "anonymous", "2", "60"),
        simple: { limit: 2, period: 60 },
      },
      {
        name: "RATE_LIMIT_SEARCH_USER",
        namespace_id: id("search", "user", "5", "60"),
        simple: { limit: 5, period: 60 },
      },
      {
        name: "RATE_LIMIT_CREATE_TOURNAMENT",
        namespace_id: id("create-tournament", "all", "1", "10"),
        simple: { limit: 1, period: 10 },
      },
    ]);
    expect(config.ratelimits.map(({ name }) => name)).toContain(
      "RATE_LIMIT_DEFAULT_ANONYMOUS",
    );
  }, 60_000);
});
