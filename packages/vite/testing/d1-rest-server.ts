import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";

const accountId = "account";
const apiToken = "token";
// Small, so a lookup has to read past the first page.
const perPage = 2;

const readBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
};

const reply = (response: ServerResponse, status: number, body: object) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const fail = (response: ServerResponse, status: number, message: string) => {
  const errors = [{ code: 7500, message }];
  reply(response, status, { success: false, errors, result: null });
};

const toJsonValue = (value: unknown) => {
  return Buffer.isBuffer(value) ? [...value] : value;
};

const runQuery = (
  database: Database.Database,
  query: { sql: string; params?: unknown[] },
) => {
  const statement = database.prepare(query.sql);
  const params = (query.params ?? []).map((param) => {
    return Array.isArray(param) ? Buffer.from(param as number[]) : param;
  });
  if (statement.reader) {
    const rows = statement.all(...params) as Record<string, unknown>[];
    const results = rows.map((row) => {
      const entries = Object.entries(row);
      return Object.fromEntries(
        entries.map(([key, value]) => {
          return [key, toJsonValue(value)];
        }),
      );
    });
    return { results, meta: { changes: 0, last_row_id: 0 } };
  }

  const { changes, lastInsertRowid } = statement.run(...params);
  const meta = { changes, last_row_id: Number(lastInsertRowid) };
  return { results: [], meta };
};

interface FakeDatabase {
  uuid: string;
  name: string;
  sqlite: Database.Database;
}

const listPath = `/accounts/${accountId}/d1/database`;

const listDatabases = (
  response: ServerResponse,
  databases: readonly FakeDatabase[],
  url: URL,
) => {
  const filter = url.searchParams.get("name") ?? "";
  const page = Number(url.searchParams.get("page") ?? "1");
  const found = databases.filter(({ name }) => name.includes(filter));
  const start = (page - 1) * perPage;
  const result = found.slice(start, start + perPage).map((database) => {
    return { uuid: database.uuid, name: database.name };
  });
  const resultInfo = { page, per_page: perPage, total_count: found.length };
  reply(response, 200, { success: true, result, result_info: resultInfo });
};

const queryDatabase = async (
  request: IncomingMessage,
  response: ServerResponse,
  sqlite: Database.Database,
) => {
  const body = (await readBody(request)) as {
    sql: string;
    batch?: { sql: string }[];
  };
  try {
    const queries = body.batch ?? [body];
    const runAll = () => queries.map((query) => runQuery(sqlite, query));
    const result = sqlite.transaction(runAll)();
    reply(response, 200, { success: true, errors: [], result });
  } catch (error) {
    fail(response, 400, error instanceof Error ? error.message : "error");
  }
};

const handleRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  databases: readonly FakeDatabase[],
) => {
  const url = new URL(request.url ?? "", "http://localhost");
  if (request.headers.authorization !== `Bearer ${apiToken}`) {
    fail(response, 403, "Authentication error");
    return;
  }

  if (request.method === "GET" && url.pathname === listPath) {
    listDatabases(response, databases, url);
    return;
  }

  const id = url.pathname.slice(listPath.length + 1, -"/query".length);
  const database = databases.find(({ uuid }) => uuid === id);
  if (request.method !== "POST" || database === undefined) {
    fail(response, 404, "No route for the URI");
    return;
  }

  await queryDatabase(request, response, database.sqlite);
};

// D1's REST API on SQLite, as far as migrate.js calls it.
// Decoys have names containing the real ones, so a lookup must match exactly.
export const startD1RestServer = async (names: readonly string[]) => {
  const decoys = names.map((name) => `${name}-old`);
  const databases = [...decoys, ...names].map((name) => {
    return { uuid: randomUUID(), name, sqlite: new Database(":memory:") };
  });

  const server = createServer((request, response) => {
    handleRequest(request, response, databases).catch((error: unknown) => {
      fail(response, 500, String(error));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const { port } = server.address() as AddressInfo;
  const env = {
    CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${port}`,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CLOUDFLARE_API_TOKEN: apiToken,
  };
  const getSqlite = (name: string) => {
    const database = databases.find((entry) => entry.name === name);
    if (database === undefined) throw new Error(`no database ${name}`);

    return database.sqlite;
  };
  const close = async () => {
    await new Promise((resolve) => {
      server.close(resolve);
    });
    for (const { sqlite } of databases) sqlite.close();
  };
  return { env, getSqlite, close };
};
