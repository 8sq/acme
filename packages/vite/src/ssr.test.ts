import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { type IncomingMessage, request } from "node:http";
import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createFixture,
  findFreePort,
  post,
  waitUntilListening,
} from "../testing/fixture-server.ts";

const { buildApp, start, startServer } = createFixture("page-forms");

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

const all = [200, 200, 200, 200, 200, 200];
// React Router checks pages; authMiddleware checks guarded resources.
const refused = [400, 400, 200, 400, 400, 403];
const guardedOnly = [200, 200, 200, 403, 403, 403];

const proxied = { "X-Forwarded-Proto": "https" };
const trusted = { TRUSTED_PROXIES: "127.0.0.1" };

describe.each<{
  name: string;
  env: object;
  sent: Record<string, string>;
  own: string;
  twin: string;
}>([
  {
    name: "on plain http",
    env: {},
    sent: {},
    own: "http://ygoma.test",
    twin: "https://ygoma.test",
  },
  {
    name: "behind a trusted https proxy",
    env: trusted,
    sent: proxied,
    own: "https://ygoma.test",
    twin: "http://ygoma.test",
  },
  {
    name: "behind an untrusted https proxy",
    env: {},
    sent: proxied,
    own: "http://ygoma.test",
    twin: "https://ygoma.test",
  },
])("posts $name", ({ env, sent, own, twin }) => {
  let child: ChildProcess;
  let port = 0;

  beforeAll(async () => {
    const server = await startServer({ ...env, ALLOWED_HOSTS: "ygoma.test" });
    ({ child, port } = server);
    await waitUntilListening(server);
  });

  afterAll(() => {
    child.kill();
  });

  it.each<{ name: string; headers: Record<string, string>; want: number[] }>([
    { name: "the same origin", headers: { Origin: own }, want: all },
    {
      name: "a browser on the same origin",
      headers: { Origin: own, "Sec-Fetch-Site": "same-origin" },
      want: all,
    },
    {
      name: "a cross-site request claiming the same origin",
      headers: { Origin: own, "Sec-Fetch-Site": "cross-site" },
      want: guardedOnly,
    },
    {
      name: "its twin on the other scheme",
      headers: { Origin: twin },
      want: refused,
    },
    {
      name: "a sibling",
      headers: { Origin: own.replace("ygoma", "other.ygoma") },
      want: refused,
    },
    {
      name: "another site",
      headers: { Origin: "https://evil.test" },
      want: refused,
    },
    { name: "an opaque origin", headers: { Origin: "null" }, want: refused },
    { name: "no origin", headers: {}, want: all },
    {
      name: "an origin the app allows itself",
      headers: { Origin: "https://partner.test" },
      want: guardedOnly,
    },
  ])("from $name", async ({ headers, want }) => {
    expect(await postToEach(port, { ...sent, ...headers })).toEqual(want);
  });
});

// Raw: http.request() refuses or fixes some of these.
const sendRaw = async (port: number, lines: string[]) => {
  const socket = connect(port, "127.0.0.1");
  const closed = once(socket, "close");
  let answer = "";
  socket.on("data", (chunk: Buffer) => {
    answer += chunk.toString();
  });
  socket.write([...lines, "Connection: close", "", ""].join("\r\n"));
  await closed;
  return answer;
};

describe("the hosts of a server", () => {
  let server: Awaited<ReturnType<typeof startServer>>;

  const getRaw = async (host: string | null, target = "/_health") => {
    const lines = [`GET ${target} HTTP/1.1`];
    if (host !== null) lines.push(`Host: ${host}`);
    const answer = await sendRaw(server.port, lines);
    return Number(answer.split(" ")[1]);
  };

  beforeAll(async () => {
    const list = "ygoma.test, b.test:8443, Bücher.test, [::1]:3000";
    server = await startServer({ ...trusted, ALLOWED_HOSTS: list });
    await waitUntilListening(server);
  });

  afterAll(() => {
    server.child.kill();
  });

  it.each([
    { host: "ygoma.test", status: 200 },
    { host: "YGOMA.test:80", status: 200 },
    { host: "b.test:8443", status: 200 },
    { host: "xn--bcher-kva.test", status: 200 },
    { host: "[0::1]:3000", status: 200 },
    { host: "ygoma.test:8443", status: 400 },
    { host: "ygoma.test.", status: 400 },
    { host: "b.test", status: 400 },
    { host: "[::1]", status: 400 },
    { host: "evil.test", status: 400 },
  ])("answer $status to a post on $host", async ({ host, status }) => {
    const answer = await post(server.port, "/resource", { Host: host });

    expect(answer.status).toBe(status);
  });

  it("never answer from the app on another", async () => {
    const lines = ["GET /missing HTTP/1.1", "Host: evil.test"];
    const answer = await sendRaw(server.port, lines);

    expect(answer).toMatch(/^HTTP\/1\.1 400 /u);
    expect(answer).toMatch(/^cache-control: no-store\r$/imu);
    expect(answer).toMatch(/^x-robots-tag: noindex\r$/imu);
    expect(answer).not.toContain("evil");
  });

  it("answer a health probe on any, and nothing near it", async () => {
    const headers = { Host: "localhost" };
    const posted = await post(server.port, "/_health", headers);

    expect(await getRaw("localhost")).toBe(200);
    expect(await getRaw("10.0.0.9:3000", "/_health?full")).toBe(200);
    expect(await getRaw("localhost", "/_health/")).toBe(400);
    expect(posted.status).toBe(400);
  });

  it.each([
    { name: "no header", host: null, target: "/_health" },
    { name: "an empty header", host: "", target: "/_health" },
    { name: "a path", host: "a.test/foo?", target: "/_health" },
    { name: "an empty port", host: "a.test:", target: "/_health" },
    { name: "port 0", host: "a.test:0", target: "/_health" },
    { name: "an escape", host: "a%2Etest", target: "/_health" },
    {
      name: "an absolute target",
      host: "ygoma.test",
      target: "http://ygoma.test/_health",
    },
  ])("answer 400 to $name", async ({ host, target }) => {
    expect(await getRaw(host, target)).toBe(400);
  });

  // No URL can hold these: node-fetch-server fails before the server entry.
  it.each([
    { name: "credentials", host: "a.test@evil.test", target: "/_health" },
    { name: "a port too high", host: "a.test:99999", target: "/_health" },
    { name: "an invalid IPv4", host: "1.2.3.4.5", target: "/_health" },
    { name: "an invalid IPv6", host: "[::1::]", target: "/_health" },
    { name: "an empty header at the root", host: "", target: "/" },
    {
      name: "an absolute target after a port",
      host: "ygoma.test:80",
      target: "http://ygoma.test/_health",
    },
  ])("answer 500 to $name", async ({ host, target }) => {
    expect(await getRaw(host, target)).toBe(500);
  });
});

const getHealth = async (port: number) => {
  const response = await fetch(`http://127.0.0.1:${port}/_health?full`);
  return response.json();
};

describe("a server on any host", () => {
  it("answers on *, and passes the hosts check", async () => {
    const server = await startServer({ ALLOWED_HOSTS: "*" });
    try {
      await waitUntilListening(server);
      const answer = await post(server.port, "/page", { Host: "any.test" });

      expect(answer.status).toBe(200);
      expect(await getHealth(server.port)).toMatchObject({
        checks: { hosts: "pass" },
      });
    } finally {
      server.child.kill();
    }
  });
});

describe("a streamed post through a trusted proxy", () => {
  let server: Awaited<ReturnType<typeof startServer>>;

  const startEcho = async () => {
    const posting = request({
      host: "127.0.0.1",
      port: server.port,
      path: "/echo",
      method: "POST",
      headers: { Host: "ygoma.test", ...proxied },
    });
    posting.write("one");
    const [response] = (await once(posting, "response")) as [IncomingMessage];
    const [chunk] = (await once(response, "data")) as [Buffer];
    expect(chunk.toString()).toBe("one");
    return { posting, response };
  };

  beforeAll(async () => {
    server = await startServer(trusted);
    await waitUntilListening(server);
  });

  afterAll(() => {
    server.child.kill();
  });

  it("reaches the app chunk by chunk", async () => {
    const { posting, response } = await startEcho();
    posting.end("two");
    const [chunk] = (await once(response, "data")) as [Buffer];

    expect(chunk.toString()).toBe("two");
  });

  it("aborts in the app when the client leaves", async () => {
    const { posting, response } = await startEcho();
    response.on("error", () => undefined);
    posting.on("error", () => undefined);
    posting.destroy();

    await vi.waitFor(() => {
      expect(server.getOutput()).toContain("the echo was aborted");
    });
  });
});

describe("an invalid ALLOWED_HOSTS", () => {
  it("stops the start, naming the entry", async () => {
    const env = { ALLOWED_HOSTS: "ygoma.test, https://b.test" };
    const { child, getOutput } = await startServer(env);
    await once(child, "close");

    expect(child.exitCode).toBe(1);
    expect(getOutput()).toContain('not "https://b.test"');
    expect(getOutput()).not.toContain("http://localhost:");
  });
});

describe("an invalid auth config", () => {
  it.each([
    {
      env: { AUTH_GOOGLE_CLIENT_ID: "id" },
      problem: "AUTH_GOOGLE_CLIENT_SECRET is missing",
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
    });
    try {
      await expect(waitUntilListening(server)).resolves.toBeUndefined();
    } finally {
      server.child.kill();
    }
  });
});

describe("the dev server", () => {
  it.each(["ygoma.test", "https://ygoma.test"])(
    "ignores ALLOWED_HOSTS=%s",
    async (value) => {
      const port = await findFreePort();
      const flags = ["--port", String(port), "--strictPort"];
      const server = start(["react-router", "dev", ...flags], {
        NODE_ENV: "development",
        // By default Vite may listen on ::1 alone, which post() may not try.
        DEVSERVER_HOST: "127.0.0.1",
        ALLOWED_HOSTS: value,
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

// Last: this build replaces the Node one.
describe("a built Worker", () => {
  beforeAll(async () => {
    await buildApp({ BUILD_TARGET: "workerd" });
  }, 60_000);

  it.each([
    { list: "ygoma.test", page: 200, hosts: "pass" },
    { list: "https://ygoma.test", page: 503, hosts: "fail" },
  ])(
    "reports $hosts for ALLOWED_HOSTS=$list",
    async ({ list, page, hosts }) => {
      const port = await findFreePort();
      const config = ["-c", "build/server/wrangler.json"];
      const flags = ["--ip", "127.0.0.1", "--port", String(port)];
      const variable = ["--var", `ALLOWED_HOSTS:${list}`];
      const command = ["wrangler", "dev", ...config, ...flags, ...variable];
      const server = start(command, { WRANGLER_SEND_METRICS: "false" });
      const closing = once(server.child, "close");
      try {
        await waitUntilListening(server);
        const answer = await post(port, "/page", {});

        expect(answer.status).toBe(page);
        expect(await getHealth(port)).toMatchObject({ checks: { hosts } });
      } finally {
        server.child.kill();
        await closing;
      }
    },
    30_000,
  );
});
