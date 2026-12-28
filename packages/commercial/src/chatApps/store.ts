import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { encrypt, decrypt } from '../crypto/aead.js'
import { loadKmsKey } from '../crypto/keys.js'
import { type Bot, type Platform, hash } from './protocol.js'

export interface Row {
  uid: string
  platform: Platform
  revision: string
  cipher: Buffer
  nonce: Buffer
  paused: boolean
  model: string
  agent: string
  allow_group: boolean
  notify: boolean
  expires_at: Date | null
  verified_at: Date | null
  last_reply: Date | null
}
function aad(uid: string, p: Platform, rev: string) {
  return Buffer.from(['personal-chat-v1', uid, p, rev].join(':'))
}
function seal(uid: string, p: Platform, rev: string, bot: Bot) {
  const key = loadKmsKey()
  try {
    return encrypt(JSON.stringify(bot), key, aad(uid, p, rev))
  } finally {
    key.fill(0)
  }
}
export function unseal(row: Row): Bot {
  const key = loadKmsKey()
  try {
    return JSON.parse(decrypt(row.cipher, row.nonce, key, aad(row.uid, row.platform, row.revision)))
  } finally {
    key.fill(0)
  }
}
export class ChatStore {
  constructor(private db: Pool) {}
  async list(uid?: string) {
    return (
      await this.db.query<Row>(
        `SELECT user_id::text AS uid, platform, revision, cipher, nonce, paused, agent, model, allow_group,
              notify, expires_at, verified_at, last_reply FROM personal_chat_apps a
       WHERE ($1::bigint IS NULL OR user_id=$1) AND EXISTS (SELECT 1 FROM users u WHERE u.id=a.user_id AND u.status='active')
       AND (expires_at IS NULL OR expires_at>now())`,
        [uid ?? null],
      )
    ).rows
  }
  async pending(uid: string, p: Platform, bot: Bot, model: string) {
    if (
      p === 'wecom' &&
      (await this.db.query('SELECT 1 FROM admin_alert_channels WHERE aibot_bot_id=$1', [bot.id]))
        .rowCount
    )
      return
    const rev = randomUUID()
    const enc = seal(uid, p, rev, {
      id: bot.id,
      secret: bot.secret,
      challenge: randomBytes(6).toString('hex'),
    })
    const identity = hash(`${p}:${bot.id}`)
    const client = await this.db.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        'DELETE FROM personal_chat_apps WHERE expires_at<=now() AND ((user_id=$1 AND platform=$2) OR identity_hash=$3)',
        [uid, p, identity],
      )
      const result = await client.query<Row>(
        `INSERT INTO personal_chat_apps
        (user_id,platform,revision,identity_hash,cipher,nonce,model,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '10 minutes') ON CONFLICT DO NOTHING RETURNING user_id::text AS uid, platform, revision, cipher, nonce, paused, agent, model, allow_group,
              notify, expires_at, verified_at, last_reply`,
        [uid, p, rev, identity, enc.ciphertext, enc.nonce, model],
      )
      await client.query('COMMIT')
      return result.rows[0]
    } catch (e) {
      await client.query('ROLLBACK')
      throw e
    } finally {
      client.release()
    }
  }
  async mutate(
    uid: string,
    p: Platform,
    rev: string,
    action: string,
    agent: string,
    allow: boolean,
    model: string,
    notify?: boolean,
    expected?: { agent: string; model: string; group: boolean },
  ) {
    if (action === 'remove')
      return (
        (
          await this.db.query(
            'DELETE FROM personal_chat_apps WHERE user_id=$1 AND platform=$2 AND revision=$3',
            [uid, p, rev],
          )
        ).rowCount === 1
      )
    return (
      (
        await this.db.query(
          `UPDATE personal_chat_apps SET
       paused=CASE WHEN $4='pause' THEN true WHEN $4='resume' THEN false ELSE paused END,
       agent=CASE WHEN $4='settings' THEN $5 ELSE agent END,
       allow_group=CASE WHEN $4='settings' THEN $6 ELSE allow_group END,
       model=CASE WHEN $4='settings' THEN $7 ELSE model END,
       notify=CASE WHEN $4='settings' THEN COALESCE($8,notify) ELSE notify END,
       notified_through=CASE WHEN ($4='settings' AND $8 AND NOT notify) OR $4='resume' THEN now() ELSE notified_through END
       WHERE user_id=$1 AND platform=$2 AND revision=$3 AND verified_at IS NOT NULL
       AND ($9::text IS NULL OR (agent=$9 AND model=$10 AND allow_group=$11))`,
          [
            uid,
            p,
            rev,
            action,
            agent,
            allow,
            model,
            notify,
            expected?.agent,
            expected?.model,
            expected?.group,
          ],
        )
      ).rowCount === 1
    )
  }
  async setNotify(uid: string, p: Platform, revision: string, enabled: boolean) {
    const result = await this.db.query(
      `UPDATE personal_chat_apps SET notify=$4,
        notified_through=CASE WHEN $4 AND NOT notify THEN now() ELSE notified_through END
        WHERE user_id=$1 AND platform=$2 AND revision=$3 AND verified_at IS NOT NULL`,
      [uid, p, revision, enabled],
    )
    return result.rowCount === 1
  }
  async current(r: Row) {
    return (
      (
        await this.db.query(
          `SELECT 1 FROM personal_chat_apps a JOIN users u ON u.id=a.user_id
      WHERE a.user_id=$1 AND a.platform=$2 AND a.revision=$3 AND NOT a.paused AND u.status='active'
      AND (a.expires_at IS NULL OR a.expires_at>now()) AND a.agent=$4 AND a.allow_group=$5 AND a.model=$6`,
          [r.uid, r.platform, r.revision, r.agent, r.allow_group, r.model],
        )
      ).rowCount === 1
    )
  }
  async persist(r: Row, bot: Bot, verify: boolean) {
    const enc = seal(r.uid, r.platform, r.revision, bot)
    const updated = await this.db.query<Row>(
      `UPDATE personal_chat_apps SET cipher=$4,nonce=$5,
      verified_at=CASE WHEN $6 THEN now() ELSE verified_at END,expires_at=CASE WHEN $6 THEN NULL ELSE expires_at END
      WHERE user_id=$1 AND platform=$2 AND revision=$3 AND NOT paused AND (expires_at IS NULL OR expires_at>now())
      AND ($6=false OR verified_at IS NULL) RETURNING user_id::text AS uid, platform, revision, cipher, nonce, paused, agent, model, allow_group,
              notify, expires_at, verified_at, last_reply`,
      [r.uid, r.platform, r.revision, enc.ciphertext, enc.nonce, verify],
    )
    if (!updated.rows[0]) throw new Error('binding changed')
    return updated.rows[0]
  }
  async replied(r: Row) {
    await this.db.query(
      'UPDATE personal_chat_apps SET last_reply=now() WHERE user_id=$1 AND platform=$2 AND revision=$3',
      [r.uid, r.platform, r.revision],
    )
  }
  async noticeState(uid: string, peer: string, message: string) {
    const { rows } = await this.db.query<{ completedAt: Date; eligible: boolean }>(
      `SELECT terminal_at AS "completedAt",
        outcome='completed' AND terminal_at>admitted_at+interval '30 seconds'
        AND terminal_at>now()-interval '2 minutes' AS eligible
       FROM turn_dispatches WHERE user_id=$1 AND session_id=$2 AND client_message_id=$3
       AND status='terminal' ORDER BY terminal_at DESC LIMIT 1`,
      [uid, peer, message],
    )
    return rows.at(0)
  }
  // Only a genuinely completed, recent web task can advance the per-binding
  // high-water mark. This also fences replay and multi-tab fanout.
  async claimNotice(r: Row, peer: string, message: string) {
    return (
      (
        await this.db.query(
          `UPDATE personal_chat_apps a SET notified_through=d.terminal_at
       FROM turn_dispatches d WHERE a.user_id=$1 AND a.platform=$2 AND a.revision=$3
       AND a.verified_at IS NOT NULL AND NOT a.paused AND a.notify
       AND d.user_id=a.user_id AND d.session_id=$4 AND d.client_message_id=$5
       AND d.status='terminal' AND d.outcome='completed'
       AND d.terminal_at>d.admitted_at+interval '30 seconds'
       AND d.terminal_at>now()-interval '2 minutes'
       AND d.terminal_at>COALESCE(a.notified_through,a.verified_at)`,
          [r.uid, r.platform, r.revision, peer, message],
        )
      ).rowCount === 1
    )
  }
  async expire() {
    await this.db.query('DELETE FROM personal_chat_apps WHERE expires_at<=now()')
  }
}
