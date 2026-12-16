import { type CompiledQuery, Kysely } from "kysely";
import { D1Dialect, batch as runBatch } from "kysely-cloudflare";
import {
  createD1RestDatabase,
  defaultApiUrl,
  isRecord,
  requestApi,
} from "./d1-rest-client.ts";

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

const locateDatabase = async (name: string) => {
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
  const databaseUrl = `${accountUrl}/d1/database/${databaseId}`;
  return { accountId, apiToken, apiUrl, databaseId, databaseName, databaseUrl };
};

// One lookup per name, however many `getDb()` calls share it.
const locations = new Map<string, ReturnType<typeof locateDatabase>>();
const getLocation = (name: string) => {
  const location = locations.get(name) ?? locateDatabase(name);
  locations.set(name, location);
  return location;
};

const openDatabase = async (name: string) => {
  const { accountId, databaseId, apiToken, apiUrl } = await getLocation(name);
  return createD1RestDatabase({ accountId, databaseId, apiToken, apiUrl });
};

const readBookmark = (body: Record<string, unknown>) => {
  const bookmark = isRecord(body.result) ? body.result.bookmark : undefined;
  if (typeof bookmark !== "string") {
    throw new TypeError("D1 answered a Time Travel result without a bookmark");
  }
  return bookmark;
};

/**
 * A Time Travel bookmark of the database, and how to restore it.
 *
 * A restore overwrites every write made since, the app's included.
 *
 * @param knownBookmark Defaults to a new bookmark of the current state.
 */
export const createRestorePoint = async (
  name: string,
  knownBookmark?: string,
) => {
  const { apiToken, databaseName, databaseUrl } = await getLocation(name);
  const bookmarkUrl = `${databaseUrl}/time_travel/bookmark`;
  const bookmark =
    knownBookmark ?? readBookmark(await requestApi(bookmarkUrl, apiToken));
  const command = `wrangler d1 time-travel restore ${databaseName} --bookmark=${bookmark}`;
  const restore = async () => {
    const restoreUrl = new URL(`${databaseUrl}/time_travel/restore`);
    restoreUrl.searchParams.set("bookmark", bookmark);
    await requestApi(restoreUrl.href, apiToken, "POST");
  };
  return { bookmark, command, restore };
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
