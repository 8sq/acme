import { type CompiledQuery, Kysely } from "kysely";
import {
  type D1DatabaseLike,
  D1Dialect,
  batch as runBatch,
} from "kysely-cloudflare";

type Statement = ReturnType<D1DatabaseLike["prepare"]>;

const defaultApiUrl = "https://api.cloudflare.com/client/v4";
// D1 ends queries at 30 s, so a longer wait means a lost request.
const requestTimeoutMs = 120_000;

type RestParam = string | number | number[] | null;

interface RestResult {
  results: Record<string, unknown>[];
  meta: { changes: number; last_row_id: number };
}

const quotes: Record<string, string> = {
  "'": "'",
  '"': '"',
  "`": "`",
  "[": "]",
};

// A `;` inside a literal, quoted name or comment ends no statement.
const hasSecondStatement = (sql: string) => {
  let hasStatementEnded = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index] ?? "";
    let tokenEnd = index;
    if (sql.startsWith("--", index)) {
      tokenEnd = sql.indexOf("\n", index);
    } else if (sql.startsWith("/*", index)) {
      tokenEnd = sql.indexOf("*/", index + 2) + 1;
    } else if (/\S/u.test(char) && hasStatementEnded) {
      return true;
    } else if (quotes[char] !== undefined) {
      tokenEnd = sql.indexOf(quotes[char], index + 1);
    } else if (char === ";") {
      hasStatementEnded = true;
    }
    // An unterminated literal or comment runs to the end.
    index = tokenEnd < index ? sql.length : tokenEnd;
  }
  return false;
};

// Booleans become 1 and 0, as kysely-cloudflare binds them.
// Blobs become byte arrays: REST reads a JSON array as a blob.
const encodeParam = (value: unknown): RestParam => {
  if (value === null || typeof value === "string") return value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof ArrayBuffer) return [...new Uint8Array(value)];
  if (ArrayBuffer.isView(value)) {
    const { buffer, byteOffset, byteLength } = value;
    return [...new Uint8Array(buffer, byteOffset, byteLength)];
  }
  const description = typeof value === "number" ? value : typeof value;
  throw new TypeError(`D1 cannot bind ${description}`);
};

const createRestQuery = (sql: string, values: readonly unknown[]) => {
  return { sql, params: values.map((value) => encodeParam(value)) };
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const formatErrors = (errors: unknown) => {
  if (!Array.isArray(errors) || errors.length === 0) return;

  const lines = errors.map((error: unknown) => {
    if (!isRecord(error)) return String(error);
    return `${String(error.code)}: ${String(error.message)}`;
  });
  return lines.join("; ");
};

const parseResult = (result: unknown): RestResult => {
  const results = isRecord(result) ? result.results : undefined;
  const meta = isRecord(result) ? result.meta : undefined;
  if (
    !Array.isArray(results) ||
    !results.every((row) => isRecord(row)) ||
    !isRecord(meta)
  ) {
    throw new Error("D1 answered a result without results and meta");
  }

  const changes = typeof meta.changes === "number" ? meta.changes : 0;
  const lastRowId = typeof meta.last_row_id === "number" ? meta.last_row_id : 0;
  return { results, meta: { changes, last_row_id: lastRowId } };
};

// Cloudflare's edge answers some 5xx errors with an HTML page.
const readBody = (response: Response, text: string) => {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    const message = `D1 answered ${response.status} with ${text.slice(0, 200)}`;
    throw new Error(message);
  }

  const detail = isRecord(body) ? formatErrors(body.errors) : undefined;
  if (!response.ok || !isRecord(body) || body.success !== true) {
    throw new Error(`D1 answered ${response.status}: ${detail ?? text}`);
  }
  return body;
};

const requestApi = async (url: string, apiToken: string, body?: unknown) => {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    text = await response.text();
  } catch (error) {
    const message =
      body === undefined
        ? "D1 sent no answer"
        : "D1 sent no answer, so the query may have run";
    throw new Error(message, { cause: error });
  }
  return readBody(response, text);
};

const sendQueries = async (
  url: string,
  apiToken: string,
  queries: readonly { sql: string }[],
) => {
  const batch = queries.length === 1 ? queries[0] : { batch: queries };
  const body = await requestApi(url, apiToken, batch);

  // A query of several statements answers a result for each.
  const results = Array.isArray(body.result) ? body.result : [];
  if (results.length < queries.length) {
    const message = `D1 answered ${results.length} results for ${queries.length} queries`;
    throw new Error(message);
  }
  return results.map((result) => parseResult(result));
};

/**
 * Where `createD1RestDatabase()` sends queries, and its token.
 */
export interface D1RestConfig {
  accountId: string;
  databaseId: string;
  apiToken: string;
  /**
   * Defaults to `https://api.cloudflare.com/client/v4`.
   */
  apiUrl?: string;
}

/**
 * The D1 binding methods `kysely-cloudflare` calls, over the REST API.
 *
 * A query failing with no answer (timeout, network) may still have run.
 */
export const createD1RestDatabase = (config: D1RestConfig): D1DatabaseLike => {
  const { accountId, databaseId, apiToken, apiUrl = defaultApiUrl } = config;
  const url = `${apiUrl}/accounts/${accountId}/d1/database/${databaseId}/query`;
  const statementQueries = new WeakMap<
    object,
    { sql: string; values: unknown[] }
  >();

  const prepare = (sql: string, values: unknown[] = []) => {
    const statement = {
      bind: (...bound: unknown[]) => prepare(sql, bound),
      // Like the binding: every statement runs, the last one's result returns.
      all: async () => {
        const query = createRestQuery(sql, values);
        const results = await sendQueries(url, apiToken, [query]);
        return results.at(-1);
      },
    } as Statement;
    statementQueries.set(statement, { sql, values });
    return statement;
  };

  const batch = async (prepared: readonly object[]) => {
    const queries = prepared.map((statement) => {
      const query = statementQueries.get(statement);
      if (query === undefined) {
        throw new TypeError("batch() takes statements from this database");
      }
      // The binding refuses several statements in one batch query.
      // REST runs them, with results that no longer map to queries.
      if (hasSecondStatement(query.sql)) {
        throw new Error("D1 batch() takes one SQL statement per query");
      }
      return createRestQuery(query.sql, query.values);
    });
    if (queries.length === 0) return [];

    return sendQueries(url, apiToken, queries);
  };

  return { prepare, batch: batch as D1DatabaseLike["batch"] };
};

// Node only: workerd's types leave `process` untyped.
const readEnv = (name: string) => {
  const { env } = process as { env: Record<string, string | undefined> };
  return env[name] ?? "";
};

const readRequiredEnv = (name: string) => {
  const value = readEnv(name);
  if (value === "") throw new Error(`${name} is not set`);

  return value;
};

// The `name` filter matches parts of names, so the exact name is picked here.
const findDatabaseId = async (
  accountUrl: string,
  apiToken: string,
  databaseName: string,
) => {
  const listUrl = new URL(`${accountUrl}/d1/database`);
  listUrl.searchParams.set("name", databaseName);
  for (let page = 1; ; page += 1) {
    listUrl.searchParams.set("page", String(page));
    // oxlint-disable-next-line no-await-in-loop -- pages come one at a time
    const body = await requestApi(listUrl.href, apiToken);
    const databases = Array.isArray(body.result) ? body.result : [];
    const found = databases.find((database: unknown) => {
      return isRecord(database) && database.name === databaseName;
    }) as Record<string, unknown> | undefined;
    if (typeof found?.uuid === "string") return found.uuid;

    const info = isRecord(body.result_info) ? body.result_info : {};
    const { per_page: perPage, total_count: totalCount } = info;
    const isLastPage =
      typeof perPage !== "number" ||
      typeof totalCount !== "number" ||
      page * perPage >= totalCount;
    if (databases.length === 0 || isLastPage) {
      const message = `no D1 database named ${databaseName}: a deploy creates it`;
      throw new Error(message);
    }
  }
};

const openDatabase = async (name: string) => {
  const databaseName = __ACME_D1_DATABASES__[name];
  if (databaseName === undefined) {
    throw new Error(`no D1 database for "${name}" in the built wrangler.json`);
  }

  const accountId = readRequiredEnv("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = readRequiredEnv("CLOUDFLARE_API_TOKEN");
  const baseUrl = readEnv("CLOUDFLARE_API_BASE_URL");
  const apiUrl = baseUrl === "" ? defaultApiUrl : baseUrl;
  const accountUrl = `${apiUrl}/accounts/${accountId}`;
  const databaseId = await findDatabaseId(accountUrl, apiToken, databaseName);
  return createD1RestDatabase({ accountId, databaseId, apiToken, apiUrl });
};

/**
 * The D1 database `<worker>-<name>`, over the REST API, for `migrate.js`.
 *
 * Reads `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` on first query.
 */
export const getDb = (name: string) => {
  const dialect = new D1Dialect({ database: () => openDatabase(name) });
  return new Kysely<unknown>({ dialect });
};

export const getDbKind = <Schema>(_db: Kysely<Schema>) => {
  return "d1" as const;
};

export const batch = <Schema>(
  db: Kysely<Schema>,
  queries: readonly CompiledQuery[],
) => {
  return runBatch(db, queries);
};

export const readAll = batch;
