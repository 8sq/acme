import { env } from "cloudflare:workers";
import { type Generated, Kysely, sql } from "kysely";
import { D1Dialect, batch } from "kysely-cloudflare";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { createD1RestDatabase } from "./d1-rest-client.ts";

declare module "vitest" {
  export interface ProvidedContext {
    d1Rest: { accountId: string; databaseId: string; apiToken: string } | null;
  }
}

const config = { accountId: "account", databaseId: "database", apiToken: "t" };
const queryUrl =
  "https://api.cloudflare.com/client/v4/accounts/account/d1/database/database/query";
const emptyResult = { results: [], meta: { changes: 0, last_row_id: 0 } };

const stubFetch = (...responses: Response[]) => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  for (const response of responses) fetchSpy.mockResolvedValueOnce(response);
  return fetchSpy;
};

const createAnswer = (result: unknown[]) => {
  return Response.json({ success: true, errors: [], result });
};

const getSentBody = (fetchSpy: ReturnType<typeof stubFetch>, call = 0) => {
  const init = fetchSpy.mock.calls[call]?.[1];
  return JSON.parse(init?.body as string) as unknown;
};

describe("createD1RestDatabase", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends values as the binding binds them", async () => {
    const fetchSpy = stubFetch(createAnswer([emptyResult]));
    const database = createD1RestDatabase(config);
    const blob = new Uint8Array([7, 0, 255, 7]).subarray(1, 3);
    await database
      .prepare("insert into t values (?, ?, ?, ?, ?, ?)")
      .bind(42, 1.5, "x", null, true, blob)
      .all();

    expect(fetchSpy.mock.calls[0]?.[0]).toBe(queryUrl);
    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer t");
    expect(getSentBody(fetchSpy)).toStrictEqual({
      sql: "insert into t values (?, ?, ?, ?, ?, ?)",
      params: [42, 1.5, "x", null, 1, [0, 255]],
    });
  });

  it("answers the last result of several statements, as the binding", async () => {
    const rows = [{ last_row: 2 }];
    const last = { results: rows, meta: { changes: 0, last_row_id: 0 } };
    stubFetch(createAnswer([emptyResult, last]));
    const database = createD1RestDatabase(config);
    const result = await database
      .prepare("select 1 first_row; select 2 last_row")
      .all();
    expect(result).toStrictEqual(last);
  });

  it("refuses values D1 cannot bind, before sending", async () => {
    const fetchSpy = stubFetch();
    const database = createD1RestDatabase(config);
    for (const value of [undefined, {}, Number.NaN, 1n]) {
      const statement = database.prepare("select ?").bind(value);
      // oxlint-disable-next-line no-await-in-loop -- one refusal at a time
      await expect(statement.all()).rejects.toThrow("D1 cannot bind");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses several statements in a batch query, before sending", async () => {
    const fetchSpy = stubFetch(
      createAnswer([emptyResult]),
      createAnswer([emptyResult]),
      createAnswer([emptyResult]),
    );
    const database = createD1RestDatabase(config);
    const trigger =
      "create temp trigger t after insert on a begin select case 1 when 1 then 2 end; select new.end; end;";
    const refused = [
      "select 1; select 2",
      "select 1; 'x'",
      `${trigger} select 1`,
    ];
    for (const query of refused) {
      const statements = [database.prepare(query)];
      // oxlint-disable-next-line no-await-in-loop -- one refusal at a time
      await expect(database.batch(statements)).rejects.toThrow(
        "D1 batch() takes one SQL statement per query",
      );
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const quoted = `select ';', ";", \`;\`, [;] -- ;\n/* ; */ ;  -- x`;
    const unterminated = "select 1; /* x";
    for (const query of [quoted, unterminated, trigger]) {
      // oxlint-disable-next-line no-await-in-loop -- one query at a time
      await database.batch([database.prepare(query)]);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("sends a batch in one request and maps its results", async () => {
    const rows = { results: [{ id: 1 }], meta: { changes: 1, last_row_id: 1 } };
    const fetchSpy = stubFetch(createAnswer([emptyResult, rows]));
    const database = createD1RestDatabase(config);
    const statements = [
      database.prepare("insert into t values (?)").bind("a"),
      database.prepare("select ? as id").bind(1),
    ];
    const results = await database.batch(statements);

    expect(getSentBody(fetchSpy)).toStrictEqual({
      batch: [
        { sql: "insert into t values (?)", params: ["a"] },
        { sql: "select ? as id", params: [1] },
      ],
    });
    expect(results).toStrictEqual([emptyResult, rows]);
    expect(await database.batch([])).toStrictEqual([]);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("refuses a batch statement from another database", async () => {
    const statement = createD1RestDatabase(config).prepare("select 1");
    const other = createD1RestDatabase(config);
    await expect(other.batch([statement])).rejects.toThrow(
      "batch() takes statements from this database",
    );
  });

  it("reports Cloudflare errors, HTML pages and odd answers", async () => {
    const cloudflareError = Response.json(
      {
        success: false,
        errors: [
          { code: 7500, message: "no such table: t" },
          { code: 7400, message: "second" },
        ],
        result: null,
      },
      { status: 400 },
    );
    const htmlError = new Response("<html>Bad gateway</html>", { status: 502 });
    stubFetch(
      cloudflareError,
      htmlError,
      createAnswer([]),
      createAnswer([{ results: "nope" }]),
    );
    const statement = createD1RestDatabase(config).prepare("select 1");

    await expect(statement.all()).rejects.toThrow(
      "D1 answered 400: 7500: no such table: t; 7400: second",
    );
    await expect(statement.all()).rejects.toThrow(
      "D1 answered 502 with <html>Bad gateway</html>",
    );
    await expect(statement.all()).rejects.toThrow(
      "D1 answered 0 results for 1 queries",
    );
    await expect(statement.all()).rejects.toThrow(
      "D1 answered a result without results and meta",
    );
  });

  it("says a query with no answer may have run", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("reset"));
    const statement = createD1RestDatabase(config).prepare("select 1");
    await expect(statement.all()).rejects.toThrow(
      "D1 sent no answer, so the request may have run",
    );
  });
});

interface ParityTable {
  id: Generated<number>;
  txt: string | number | null;
  untyped: number | boolean | null;
  data: Uint8Array | null;
}

const runParitySteps = async (db: Kysely<Record<string, ParityTable>>) => {
  const table = "acme_rest_parity";
  await sql`drop table if exists ${sql.table(table)}`.execute(db);
  await sql`create table ${sql.table(table)} (id integer primary key, txt text, untyped, data blob)`.execute(
    db,
  );
  const inserted = await db
    .insertInto(table)
    .values([
      { txt: 42, untyped: 42, data: new Uint8Array([0, 255]) },
      { txt: 1.5, untyped: true, data: null },
    ])
    .executeTakeFirst();
  const rawInsert =
    await sql`insert into ${sql.table(table)} (txt) values (${7})`.execute(db);
  const failedBatch = await batch(db, [
    db.insertInto(table).values({ txt: "lost" }).compile(),
    sql`insert into missing values (1)`.compile(db),
  ]).catch(() => "failed");
  const { rows } = await sql`
    select id, txt, typeof(txt) as txt_type, untyped,
      typeof(untyped) as untyped_type, hex(data) as data, ${9} / 2 as half
    from ${sql.table(table)} order by id`.execute(db);
  const trigger = sql`create trigger acme_rest_trigger after insert on ${sql.table(table)} begin update ${sql.table(table)} set txt = 'triggered' where id = new.id; end`;
  await batch(db, [
    trigger.compile(db),
    db
      .insertInto(table)
      .values({ txt: "x", untyped: null, data: null })
      .compile(),
  ]);
  const triggered = await db
    .selectFrom(table)
    .select("txt")
    .where("txt", "=", "triggered")
    .execute();
  const updated = await db
    .updateTable(table)
    .set({ untyped: null })
    .executeTakeFirst();
  await sql`drop table ${sql.table(table)}`.execute(db);
  return { inserted, rawInsert, failedBatch, rows, triggered, updated };
};

const d1Rest = inject("d1Rest");

describe.runIf(d1Rest !== null)("createD1RestDatabase on a real D1", () => {
  it("answers as the binding does", async () => {
    const createDb = (
      database: D1Database | ReturnType<typeof createD1RestDatabase>,
    ) => {
      return new Kysely<Record<string, ParityTable>>({
        dialect: new D1Dialect({ database }),
      });
    };
    const binding = (env as unknown as { DB: D1Database }).DB;
    const expected = await runParitySteps(createDb(binding));
    if (d1Rest === null) throw new Error("runIf skips this without d1Rest");
    const restDb = createDb(createD1RestDatabase(d1Rest));
    const actual = await runParitySteps(restDb);
    expect(actual).toStrictEqual(expected);
  });
});
