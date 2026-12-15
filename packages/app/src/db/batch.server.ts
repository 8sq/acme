import {
  type CompiledQuery,
  type ControlledTransaction,
  type Kysely,
  type OperationNode,
  type QueryResult,
  SelectQueryNode,
  type Transaction,
} from "kysely";
import { batch as runBatch, readAll as runReadAll } from "#runtime/db";

// TypeScript infers no Tables from a Transaction given where a Kysely is due.
type AnyDb<Tables> =
  | Kysely<Tables>
  | Transaction<Tables>
  | ControlledTransaction<Tables, string[]>;

/**
 * One `QueryResult` per query passed to `batch()` or `readAll()`, in order.
 */
export type BatchResults<Queries extends readonly CompiledQuery[]> = {
  [Index in keyof Queries]: Queries[Index] extends CompiledQuery<infer Row>
    ? QueryResult<Row>
    : never;
};

/**
 * Runs compiled queries atomically, in order: all succeed or none do.
 * Every query runs on `db`, whichever database compiled it.
 *
 * Postgres retries the whole batch on serialization failures, up to 10 times.
 *
 * Given a transaction, runs in a savepoint without retries.
 * Other queries on that transaction wait until the batch ends.
 * A failure undoes only the batch's writes, so the transaction stays usable.
 * A `SuppressedError` means the rollback failed: roll the transaction back.
 */
export const batch = async <Tables, Queries extends readonly CompiledQuery[]>(
  db: AnyDb<Tables>,
  queries: readonly [...Queries],
) => {
  const results = await runBatch(db, queries);
  return results as BatchResults<Queries>;
};

// CTEs count too: `with x as (insert ...) select` writes.
const isSelect = (node: OperationNode): boolean => {
  if (!SelectQueryNode.is(node)) return false;

  const ctes = node.with?.expressions ?? [];
  return ctes.every((cte) => isSelect(cte.expression));
};

/**
 * Runs compiled SELECT queries, with no atomicity or shared snapshot.
 */
export const readAll = async <Tables, Queries extends readonly CompiledQuery[]>(
  db: AnyDb<Tables>,
  queries: readonly [...Queries],
) => {
  if (!queries.every((query) => isSelect(query.query))) {
    throw new Error("readAll() takes SELECT queries only");
  }

  const results = await runReadAll(db, queries);
  return results as BatchResults<Queries>;
};
