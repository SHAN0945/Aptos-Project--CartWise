import pg from "pg";

// int8 columns (money) come back from pg as strings by default. Amounts here always fit in a double.
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`int8 out of range: ${v}`);
  return n;
});

/** An error with an HTTP status and a stable machine-readable code. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

/** Two-key advisory locks: the first key names the lock space, so the spaces never collide. */
export const LOCK_PUBLISH = 1; // (1, 0): numbering rule-set versions
export const LOCK_CUSTOMER = 2; // (2, hashtext(customer)): one customer's checkouts, across replicas

export type Db = pg.Pool | pg.PoolClient;

/** Run `fn` in one transaction: commit if it returns, roll back if it throws. */
export async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  // A connection can drop while the transaction is between queries (checkout waits on repricing).
  // The client then emits 'error', which would kill the process if nobody listened. Record it, so
  // the dead connection is destroyed on release instead of going back to the pool.
  let broken: Error | undefined;
  const onError = (e: Error) => (broken = e);
  c.on("error", onError);
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch((err: Error) => (broken ??= err));
    throw e;
  } finally {
    c.off("error", onError);
    c.release(broken);
  }
}
