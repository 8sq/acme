import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createFixture,
  findFreePort,
  post,
  waitUntilListening,
} from "../testing/fixture-server.ts";

const { buildApp, start, startServer } = createFixture("page-forms");
const publicOrigin = "https://ygoma.test";

const paths = [
  "/page",
  "/page.data",
  "/resource",
  "/guarded/page",
  "/guarded/page.data",
  "/guarded/resource",
];

const postToEach = async (port: number, headers: Record<string, string>) => {
  const posts = paths.map(async (url) => {
    const { status } = await post(port, url, headers);
    return status;
  });
  return Promise.all(posts);
};

await buildApp();

describe("posts with PUBLIC_ORIGIN", () => {
  let child: ChildProcess;
  let port = 0;

  beforeAll(async () => {
    const server = await startServer({ PUBLIC_ORIGIN: publicOrigin });
    ({ child, port } = server);
    await waitUntilListening(server);
  });

  afterAll(() => {
    child.kill();
  });

  it.each<{ name: string; headers: Record<string, string>; want: number[] }>([
    {
      name: "the public origin",
      headers: { Origin: publicOrigin },
      want: [200, 200, 200, 200, 200, 200],
    },
    {
      name: "the public origin, through a proxy that rewrites Host",
      headers: { Origin: publicOrigin, Host: "app:3000" },
      want: [200, 200, 200, 200, 200, 200],
    },
    {
      name: "a browser on the public origin",
      headers: { Origin: publicOrigin, "Sec-Fetch-Site": "same-origin" },
      want: [200, 200, 200, 200, 200, 200],
    },
    {
      name: "a cross-site request claiming the public origin",
      headers: { Origin: publicOrigin, "Sec-Fetch-Site": "cross-site" },
      want: [200, 200, 200, 403, 403, 403],
    },
    {
      name: "its http:// twin",
      headers: { Origin: "http://ygoma.test" },
      want: [200, 200, 200, 403, 403, 403],
    },
    {
      name: "another site",
      headers: { Origin: "https://evil.test" },
      want: [400, 400, 200, 400, 400, 403],
    },
    {
      name: "a sibling",
      headers: { Origin: "https://other.ygoma.test" },
      want: [400, 400, 200, 400, 400, 403],
    },
    {
      name: "an opaque origin",
      headers: { Origin: "null" },
      want: [400, 400, 200, 400, 400, 403],
    },
    {
      name: "no origin",
      headers: {},
      want: [200, 200, 200, 200, 200, 200],
    },
    {
      name: "an origin the app allows itself",
      headers: { Origin: "https://partner.test" },
      want: [200, 200, 200, 403, 403, 403],
    },
  ])("from $name", async ({ headers, want }) => {
    expect(await postToEach(port, headers)).toEqual(want);
  });
});

describe.each([{ env: {} }, { env: { PUBLIC_ORIGIN: "" } }])(
  "posts with $env",
  ({ env }) => {
    let child: ChildProcess;
    let port = 0;

    beforeAll(async () => {
      const server = await startServer(env);
      ({ child, port } = server);
      await waitUntilListening(server);
    });

    afterAll(() => {
      child.kill();
    });

    it.each([
      { origin: "http://ygoma.test", want: [200, 200, 200, 200, 200, 200] },
      { origin: publicOrigin, want: [400, 400, 200, 400, 400, 200] },
      { origin: "https://evil.test", want: [400, 400, 200, 400, 400, 403] },
      { origin: "https://partner.test", want: [200, 200, 200, 403, 403, 403] },
    ])("from $origin", async ({ origin, want }) => {
      expect(await postToEach(port, { Origin: origin })).toEqual(want);
    });
  },
);

describe("an invalid PUBLIC_ORIGIN", () => {
  it.each([
    "ygoma.test",
    "ftp://ygoma.test",
    "https://ygoma.test/app",
    "https://*.ygoma.test",
  ])("stops the start: %s", async (value) => {
    const { child, getOutput } = await startServer({ PUBLIC_ORIGIN: value });
    await once(child, "close");

    expect(child.exitCode).toBe(1);
    expect(getOutput()).toContain("PUBLIC_ORIGIN must be");
    expect(getOutput()).not.toContain("http://localhost:");
  });
});

describe("an invalid auth config", () => {
  it.each([
    {
      env: { AUTH_GOOGLE_CLIENT_ID: "id", PUBLIC_ORIGIN: publicOrigin },
      problem: "AUTH_GOOGLE_CLIENT_SECRET is missing",
    },
    {
      env: { AUTH_GOOGLE_CLIENT_ID: "id", AUTH_GOOGLE_CLIENT_SECRET: "secret" },
      problem: "PUBLIC_ORIGIN is needed beside AUTH_* providers",
    },
    {
      env: { AUTH_PASSWORD_PEPPER: "short" },
      problem: "AUTH_PASSWORD_PEPPER must be base64url",
    },
  ])("stops the start: $problem", async ({ env, problem }) => {
    const { child, getOutput } = await startServer(env);
    await once(child, "close");

    expect(child.exitCode).toBe(1);
    expect(getOutput()).toContain(problem);
    expect(getOutput()).not.toContain("http://localhost:");
  });

  it("lets a valid one start", async () => {
    const server = await startServer({
      AUTH_GOOGLE_CLIENT_ID: "id",
      AUTH_GOOGLE_CLIENT_SECRET: "secret",
      PUBLIC_ORIGIN: publicOrigin,
    });
    try {
      await expect(waitUntilListening(server)).resolves.toBeUndefined();
    } finally {
      server.child.kill();
    }
  });
});

describe("the dev server", () => {
  it.each([publicOrigin, "ygoma.test"])(
    "ignores PUBLIC_ORIGIN=%s",
    async (value) => {
      const port = await findFreePort();
      const flags = ["--port", String(port), "--strictPort"];
      const server = start(["react-router", "dev", ...flags], {
        NODE_ENV: "development",
        // By default Vite may listen on ::1 alone, which post() may not try.
        DEVSERVER_HOST: "127.0.0.1",
        PUBLIC_ORIGIN: value,
      });
      const closing = once(server.child, "close");
      try {
        await waitUntilListening(server);
        const host = `localhost:${port}`;
        const headers = { Host: host, Origin: `http://${host}` };
        const statuses = await postToEach(port, headers);

        expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
      } finally {
        server.child.kill();
        await closing;
      }
    },
    30_000,
  );
});
