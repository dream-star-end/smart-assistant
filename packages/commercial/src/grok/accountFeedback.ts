/** Vision and search only bump counters. The relay additionally tracks account
 * health and distinguishes provider outages from rejected client requests. */
import { query, type QueryRunner } from "../db/queries.js";

export function grokAccountSignal(status: number): "success" | "failure" | null {
  if (status < 400) return "success";
  if (status === 401 || status === 402 || status === 403 || status === 429) return "failure";
  return null;
}

export async function pickGrokAccountId(): Promise<bigint | null> {
  const result = await query<{ id: string }>(
    `SELECT id::text AS id
       FROM claude_accounts
      WHERE provider = 'grok' AND status = 'active'
      ORDER BY last_used_at ASC NULLS FIRST
      LIMIT 1`,
  );
  const id = result.rows[0]?.id;
  return id ? BigInt(id) : null;
}

export async function recordGrokAccountStatus(
  surface: "vision" | "search", accountId: bigint, statusCode: number, runner?: QueryRunner,
): Promise<void> {
  const outcome = grokAccountSignal(statusCode);
  if (!outcome) return;
  if (outcome === "success") {
    await query(
      `UPDATE claude_accounts
          SET success_count = success_count + 1, last_used_at = NOW(), last_error = NULL, updated_at = NOW()
        WHERE id = $1 AND provider = 'grok'`,
      [String(accountId)],
      runner,
    );
    return;
  }
  await query(
    `UPDATE claude_accounts
        SET fail_count = fail_count + 1, last_used_at = NOW(), last_error = $2, updated_at = NOW()
      WHERE id = $1 AND provider = 'grok'`,
    [String(accountId), `grok_${surface}_http_${statusCode}`],
    runner,
  );
}
