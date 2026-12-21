import { spawn } from "node:child_process";
import { once } from "node:events";
import { type IncomingHttpHeaders, request } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import path from "node:path";

const binPath = path.join(import.meta.dirname, "../node_modules/.bin");

export const findFreePort = async () => {
  const server = createServer().listen(0);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
};

// Builds and serves a fixture in production mode, apart from the shell's setup.
export const createFixture = (name: string) => {
  const fixturePath = path.join(import.meta.dirname, "../fixtures", name);

  const start = (command: string[], env: object = {}) => {
    const [bin = "", ...args] = command;
    const inherited = {
      ...process.env,
      PUBLIC_ORIGIN: undefined,
      TRUSTED_PROXIES: undefined,
    };
    const child = spawn(path.join(binPath, bin), args, {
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

  const buildApp = async (env: object = {}) => {
    const { child, getOutput } = start(["react-router", "build"], env);
    await once(child, "close");
    if (child.exitCode !== 0) throw new Error(getOutput());
  };

  const startServer = async (env: object) => {
    const port = await findFreePort();
    const command = ["react-router-serve", "build/server/index.js"];
    const server = start(command, { ...env, PORT: String(port) });
    return { ...server, port };
  };

  return { fixturePath, start, buildApp, startServer };
};

export const waitUntilListening = async ({
  child,
  getOutput,
}: ReturnType<ReturnType<typeof createFixture>["start"]>) => {
  while (!/http:\/\/(?:localhost|127\.0\.0\.1):/u.test(getOutput())) {
    if (child.exitCode !== null) throw new Error(getOutput());
    // oxlint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
};

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
}

// fetch() ignores a Host header.
export const post = async (
  port: number,
  url: string,
  headers: Record<string, string>,
) => {
  const type = "application/x-www-form-urlencoded";
  // Not localhost: it resolves to ::1 on some hosts, changing the peer.
  const posting = request({
    host: "127.0.0.1",
    port,
    path: url,
    method: "POST",
    headers: { Host: "ygoma.test", "Content-Type": type, ...headers },
  });
  posting.end("name=Yugi");
  const { promise, resolve, reject } = Promise.withResolvers<Answer>();
  posting.on("error", reject);
  posting.on("response", (response) => {
    response.resume();
    resolve({ status: response.statusCode ?? 0, headers: response.headers });
  });
  return promise;
};
