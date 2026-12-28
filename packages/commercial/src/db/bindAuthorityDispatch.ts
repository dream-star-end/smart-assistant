import type { Pool, PoolClient } from "pg";
import { DISPATCH_LEASE_TTL_MS } from "./liveDispatchLease.js";

/** Placeholder owner written by cron-origin-inject before a real bridge conn exists. */
export const CRON_ORIGIN_OWNER_PREFIX = "cron-origin:";

export interface AuthorityTurnDispatchBinding {
  authorityTurnId: string;
  userId: bigint;
  model: string;
  sessionId: string;
  dispatchId: string;
  attemptNo: number;
}

export class VerificationSponsorshipInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerificationSponsorshipInvariantError";
  }
}

interface TurnDispatchAdmissionRow {
  user_id: string;
  session_id: string;
  model: string | null;
  attempt_no: number;
  status: string;
  owner_id: string | null;
  lease_epoch: string;
  lease_until: Date | null;
  agent_container_id?: string | null;
  runtime_kind?: string | null;
}

export interface AuthorityTurnDispatchRow {
  authority_turn_id: string;
  user_id: string;
  dispatch_model: string | null;
  canonical_model: string;
  session_id: string;
  dispatch_id: string;
  attempt_no: number;
  dispatch_user_id?: string;
  dispatch_session_id?: string;
  row_dispatch_model?: string | null;
  dispatch_attempt_no?: number;
}

interface AuthorityBindingInput {
  authorityTurnId: string;
  dispatchId: string;
  userId: bigint;
  sessionId: string;
  dispatchModel: string | null;
  canonicalModel: string;
  attemptNo: number;
  ownerId: string;
  leaseEpoch: number;
  agentContainerId?: number | null;
  runtimeKind?: string | null;
}

function validateBindingInput(input: AuthorityBindingInput): void {
  if (
    !/^[0-9a-f]{32}$/.test(input.authorityTurnId) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.dispatchId) ||
    (input.dispatchModel !== null && !/^[A-Za-z0-9._-]{1,64}$/.test(input.dispatchModel)) ||
    !/^[A-Za-z0-9._-]{1,64}$/.test(input.canonicalModel) ||
    input.sessionId.length === 0 || input.sessionId.length > 256 ||
    !Number.isInteger(input.attemptNo) || input.attemptNo < 1 ||
    input.ownerId.length === 0 ||
    !Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 0
  ) {
    throw new VerificationSponsorshipInvariantError("invalid authority turn dispatch identity");
  }
  validateCarrier(input);
}

function validateCarrier(input: AuthorityBindingInput): void {
  if (
    (input.agentContainerId !== undefined && input.agentContainerId !== null && (!Number.isSafeInteger(input.agentContainerId) || input.agentContainerId < 1)) ||
    (input.runtimeKind !== undefined && input.runtimeKind !== null && input.runtimeKind !== "docker" && input.runtimeKind !== "desktop")
  ) {
    throw new VerificationSponsorshipInvariantError("invalid authority turn dispatch identity");
  }
}

function matchesLockedDispatch(input: AuthorityBindingInput, d: TurnDispatchAdmissionRow): boolean {
  const containerMatches =
    input.agentContainerId === undefined ||
    input.agentContainerId === null ||
    d.agent_container_id === undefined ||
    d.agent_container_id === null ||
    String(d.agent_container_id) === String(input.agentContainerId);
  return containerMatches &&
    d.user_id === input.userId.toString() &&
    d.session_id === input.sessionId &&
    d.attempt_no === input.attemptNo &&
    d.status === "admitted" &&
    d.lease_epoch === String(input.leaseEpoch);
}

function needsCarrierStamp(input: AuthorityBindingInput, d: TurnDispatchAdmissionRow): boolean {
  return (
    input.agentContainerId !== undefined &&
    input.agentContainerId !== null &&
    "agent_container_id" in d &&
    (d.agent_container_id === null || (input.runtimeKind !== undefined && input.runtimeKind !== null && d.runtime_kind === null))
  );
}

async function lockedDispatch(
  client: PoolClient,
  input: AuthorityBindingInput,
): Promise<TurnDispatchAdmissionRow> {
  const dispatch = await client.query<TurnDispatchAdmissionRow>(
    `SELECT user_id::text,session_id,model,attempt_no,status,owner_id,
              lease_epoch::text,lease_until,agent_container_id::text,runtime_kind
         FROM turn_dispatches
        WHERE dispatch_id=$1
        FOR UPDATE`,
    [input.dispatchId],
  );
  let d = dispatch.rows[0];
  if (d === undefined) {
    throw new VerificationSponsorshipInvariantError("authority turn dispatch identity mismatch");
  }
  const coreMatches = matchesLockedDispatch(input, d);
  const dispatchMatches = coreMatches &&
    d.model === input.dispatchModel &&
    d.owner_id === input.ownerId &&
    d.lease_until !== null && d.lease_until.getTime() > Date.now();
  if (!dispatchMatches) {
    const adoptable = coreMatches &&
      typeof d.owner_id === "string" &&
      d.owner_id.startsWith(CRON_ORIGIN_OWNER_PREFIX);
    if (!adoptable) {
      throw new VerificationSponsorshipInvariantError("authority turn dispatch identity mismatch");
    }
    d = await adoptCronDispatch(client, input);
  } else if (needsCarrierStamp(input, d)) {
    // cron-origin turns retain their `cron-origin:<clientMessageId>` owner_id for
    // receipt/heartbeat CAS, so dispatchMatches is true when model/lease match.
    // Stamp the claiming container carrier atomically under the same FOR UPDATE lock.
    await client.query(
      `UPDATE turn_dispatches
            SET agent_container_id = COALESCE(agent_container_id, $2),
                runtime_kind = COALESCE(runtime_kind, $3)
          WHERE dispatch_id = $1`,
      [input.dispatchId, input.agentContainerId, input.runtimeKind ?? null],
    );
    d = {
      ...d,
      agent_container_id: d.agent_container_id ?? String(input.agentContainerId),
      runtime_kind: d.runtime_kind ?? (input.runtimeKind ?? null),
    };
  }
  return d;
}

async function adoptCronDispatch(
  client: PoolClient,
  input: AuthorityBindingInput,
): Promise<TurnDispatchAdmissionRow> {
  // Atomic adoption: only one connection can take a cron-origin placeholder.
  // lease_epoch is left unchanged so the in-memory admitted dispatch keeps its heartbeat fence.
  const adopted = await client.query<TurnDispatchAdmissionRow>(
    `UPDATE turn_dispatches
            SET owner_id = $2,
                lease_until = NOW() + ($3::bigint * INTERVAL '1 millisecond'),
                model = $4,
                agent_container_id = COALESCE(agent_container_id, $9),
                runtime_kind = COALESCE(runtime_kind, $10)
          WHERE dispatch_id = $1
            AND owner_id LIKE 'cron-origin:%'
            AND status = 'admitted'
            AND user_id = $5
            AND session_id = $6
            AND attempt_no = $7
            AND lease_epoch = $8
          RETURNING user_id::text,session_id,model,attempt_no,status,owner_id,
                    lease_epoch::text,lease_until,agent_container_id::text,runtime_kind`,
    [
      input.dispatchId,
      input.ownerId,
      DISPATCH_LEASE_TTL_MS,
      input.dispatchModel,
      input.userId.toString(),
      input.sessionId,
      input.attemptNo,
      String(input.leaseEpoch),
      input.agentContainerId ?? null,
      input.runtimeKind ?? null,
    ],
  );
  if (adopted.rowCount !== 1 || adopted.rows[0] === undefined) {
    throw new VerificationSponsorshipInvariantError("authority turn dispatch identity mismatch");
  }
  const d = adopted.rows[0];
  if (
    d.owner_id !== input.ownerId ||
    d.model !== input.dispatchModel ||
    d.status !== "admitted" ||
    d.lease_until === null ||
    d.lease_until.getTime() <= Date.now()
  ) {
    throw new VerificationSponsorshipInvariantError("authority turn dispatch identity mismatch");
  }
  return d;
}

async function persistExactMapping(
  client: PoolClient,
  input: AuthorityBindingInput,
  d: TurnDispatchAdmissionRow,
): Promise<void> {
  await client.query(
    `INSERT INTO authority_turn_dispatches
         (authority_turn_id,user_id,dispatch_model,canonical_model,session_id,dispatch_id,attempt_no)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT DO NOTHING`,
    [
      input.authorityTurnId,
      d.user_id,
      d.model,
      input.canonicalModel,
      d.session_id,
      input.dispatchId,
      d.attempt_no,
    ],
  );
  const exact = await client.query<AuthorityTurnDispatchRow>(
    `SELECT authority_turn_id,user_id::text,dispatch_model,canonical_model,session_id,
              dispatch_id::text,attempt_no
         FROM authority_turn_dispatches
        WHERE authority_turn_id=$1 OR (dispatch_id=$2 AND attempt_no=$3)
        ORDER BY authority_turn_id`,
    [input.authorityTurnId, input.dispatchId, d.attempt_no],
  );
  const admitted = exact.rows[0];
  const exactMatch = exact.rows.length === 1 && admitted !== undefined &&
    admitted.authority_turn_id === input.authorityTurnId &&
    admitted.user_id === d.user_id &&
    admitted.dispatch_model === d.model &&
    admitted.canonical_model === input.canonicalModel &&
    admitted.session_id === d.session_id &&
    admitted.dispatch_id === input.dispatchId &&
    admitted.attempt_no === d.attempt_no;
  if (!exactMatch) {
    throw new VerificationSponsorshipInvariantError("authority turn dispatch mapping conflict");
  }
}

/**
 * Before a CCB frame reaches the runtime, bind its freshly minted signed turn id to the exact
 * durable dispatch row held by this bridge.  All persisted identity fields come from the locked
 * database row; caller values are only equality fences against stale or miswired bridge state.
 *
 * cron-origin-inject admits on master with owner_id=`cron-origin:…` and no future connId.
 * The container bridge later binds with the live connId; that row is adopted atomically
 * (owner/lease/model stamped) instead of failing the identity fence. Non-cron rows keep
 * the original owner/lease/model checks so a live connection cannot steal another conn's turn.
 */
export async function bindAuthorityTurnDispatch(
  pool: Pool,
  input: AuthorityBindingInput,
): Promise<AuthorityTurnDispatchBinding> {
  validateBindingInput(input);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const d = await lockedDispatch(client, input);
    await persistExactMapping(client, input, d);
    await client.query("COMMIT");
    return {
      authorityTurnId: input.authorityTurnId,
      userId: BigInt(d.user_id),
      model: input.canonicalModel,
      sessionId: d.session_id,
      dispatchId: input.dispatchId,
      attemptNo: d.attempt_no,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
