import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const fixturePath = path.join(import.meta.dirname, "../fixtures/page-forms");
const binPath = path.join(import.meta.dirname, "../node_modules/.bin");
const publicOrigin = "https://ygoma.test";
const pepper = randomBytes(32).toString("base64url");

const start = (command: string[], env: object = {}) => {
  const [name = "", ...args] = command;
  const inherited = {
    ...process.env,
    PUBLIC_ORIGIN: undefined,
    AUTH_PASSWORD_PEPPER: pepper,
  };
  const child = spawn(path.join(binPath, name), args, {
    cwd: fixturePath,
    env: { ...inherited, NODE_ENV: "production", ...env },
  });
  let output = "";
  const append = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  return { child, getOutput: () => output };
};

const buildApp = async () => {
  const { child, getOutput } = start(["react-router", "build"]);
  await once(child, "close");
  if (child.exitCode !== 0) throw new Error(getOutput());
};

const findFreePort = async () => {
  const server = createServer().listen(0);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
};

const startServer = async (env: object) => {
  const port = await findFreePort();
  const command = ["react-router-serve", "build/server/index.js"];
  const server = start(command, { ...env, PORT: String(port) });
  return { ...server, port };
};

const waitUntilListening = async ({
  child,
  getOutput,
}: ReturnType<typeof start>) => {
  while (!/http:\/\/(?:localhost|127\.0\.0\.1):/u.test(getOutput())) {
    if (child.exitCode !== null) throw new Error(getOutput());
    // oxlint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
};

// fetch() ignores a Host header.
const post = async (
  port: number,
  url: string,
  headers: Record<string, string>,
) => {
  const type = "application/x-www-form-urlencoded";
  const posting = request({
    port,
    path: url,
    method: "POST",
    headers: { Host: "ygoma.test", "Content-Type": type, ...headers },
  });
  posting.end("name=Yugi");
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  posting.on("error", reject);
  posting.on("response", (response) => {
    response.resume();
    resolve(response.statusCode ?? 0);
  });
  return promise;
};

const paths = [
  "/page",
  "/page.data",
  "/resource",
  "/guarded/page",
  "/guarded/page.data",
  "/guarded/resource",
];

const postToEach = async (port: number, headers: Record<string, string>) => {
  const posts = paths.map((url) => post(port, url, headers));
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
      env: { ACME_TEST_LOGIN: "enabled" },
      problem: "ACME_TEST_LOGIN works on Node in the dev server only",
    },
    {
      env: { AUTH_PASSWORD_PEPPER: "" },
      problem: "AUTH_PASSWORD_PEPPER is needed unless AUTH_PASSWORD=off",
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
