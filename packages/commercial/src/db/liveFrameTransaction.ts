import type { Pool, PoolClient } from "pg";

export async function withTx<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  beginSql = "BEGIN",
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(beginSql);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
    throw error;
  } finally {
    client.release();
  }
}
