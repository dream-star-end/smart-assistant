import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import { after, before, describe, test } from 'node:test'

import {
  HttpPromptQueueClient,
  PromptQueueClientError,
  type PromptQueueWireOwner,
} from '../promptQueueClient.js'

const owner: PromptQueueWireOwner = {
  sessionKey: 'agent:main:webchat:dm:peer-1',
  clientSessionId: 'peer-1',
  agentId: 'main',
  peer: { id: 'peer-1', kind: 'dm' },
}

const snapshot = (userId = '42', version = '9007199254740993123456789') => ({
  type: 'outbound.prompt_queue.snapshot',
  owner: {
    userId,
    sessionKey: owner.sessionKey,
    clientSessionId: owner.clientSessionId,
    agentId: owner.agentId,
  },
  version,
  activeTurn: null,
  items: [],
  serverTs: 1,
})

describe('HttpPromptQueueClient strict P1 boundary', () => {
  let server: Server
  let baseUrl = ''
  let response: unknown

  before(async () => {
    server = createServer((_request, outgoing) => {
      const encoded = JSON.stringify(response)
      outgoing.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(encoded)),
      })
      outgoing.end(encoded)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const client = () => new HttpPromptQueueClient({ baseUrl, bearer: 'secret', userId: '42' })

  test('preserves canonical decimal versions beyond Number precision', async () => {
    response = { ok: true, snapshot: snapshot() }
    const value = await client().snapshot(owner)
    assert.equal(value.version, '9007199254740993123456789')
  })

  test('rejects owner drift, unknown response fields and non-canonical decimals', async () => {
    response = { ok: true, snapshot: snapshot('43') }
    await assert.rejects(client().snapshot(owner), PromptQueueClientError)

    response = { ok: true, snapshot: { ...snapshot(), guessedReceipt: true } }
    await assert.rejects(client().snapshot(owner), PromptQueueClientError)

    response = { ok: true, snapshot: snapshot('42', '01') }
    await assert.rejects(client().snapshot(owner), PromptQueueClientError)
  })

  test('detail uses the attachment-sized response budget and validates the exact item', async () => {
    const largeText = 'x'.repeat(3 * 1024 * 1024)
    const canonical = JSON.stringify({ text: largeText })
    response = {
      ok: true,
      detail: {
        owner: snapshot().owner,
        snapshotVersion: '9',
        itemId: 'item-1',
        clientMessageId: 'message-1',
        state: 'dispatch_claimed',
        content: { text: largeText },
        contentHash: createHash('sha256').update(canonical).digest('hex'),
        contentBytes: String(Buffer.byteLength(canonical)),
        attachments: [],
        requestedExecution: { agentId: 'main' },
        createdAt: 1,
        updatedAt: 2,
      },
    }
    const detail = await client().detail(owner, 'item-1')
    assert.equal((detail.content.text as string).length, largeText.length)

    await assert.rejects(client().detail(owner, 'different-item'), PromptQueueClientError)
  })

  test('detail accepts four-state collabMode including swarm and rejects unknown values', async () => {
    const text = 'hello swarm'
    const canonical = JSON.stringify({ text })
    const baseDetail = {
      owner: snapshot().owner,
      snapshotVersion: '10',
      itemId: 'item-swarm',
      clientMessageId: 'message-swarm',
      state: 'dispatch_claimed',
      content: { text },
      contentHash: createHash('sha256').update(canonical).digest('hex'),
      contentBytes: String(Buffer.byteLength(canonical)),
      attachments: [],
      requestedExecution: { agentId: 'main', collabMode: 'swarm', swarmMode: true, swarmAllowCrossFamily: true },
      createdAt: 1,
      updatedAt: 2,
    }
    response = { ok: true, detail: baseDetail }
    const detail = await client().detail(owner, 'item-swarm')
    assert.equal(detail.requestedExecution.collabMode, 'swarm')
    assert.equal(detail.requestedExecution.swarmAllowCrossFamily, true)
    response = {
      ok: true,
      detail: {
        ...baseDetail,
        requestedExecution: { ...baseDetail.requestedExecution, swarmAllowCrossFamily: 'true' },
      },
    }
    await assert.rejects(client().detail(owner, 'item-swarm'), PromptQueueClientError)

    response = {
      ok: true,
      detail: {
        ...baseDetail,
        requestedExecution: { agentId: 'main', collabMode: 'bogus' },
      },
    }
    await assert.rejects(client().detail(owner, 'item-swarm'), PromptQueueClientError)

    response = {
      ok: true,
      detail: {
        ...baseDetail,
        requestedExecution: { agentId: 'main', effortLevel: 'persistent' },
      },
    }
    const persistentDetail = await client().detail(owner, 'item-swarm')
    assert.equal(persistentDetail.requestedExecution.effortLevel, 'persistent')
    assert.equal(persistentDetail.requestedExecution.persistentLimits, undefined)

    response = {
      ok: true,
      detail: {
        ...baseDetail,
        requestedExecution: { agentId: 'main', effortLevel: 'persistent', persistentLimits: { minutes: 10, tokens: 50_000 } },
      },
    }
    const legacyDetail = await client().detail(owner, 'item-swarm')
    assert.equal(legacyDetail.requestedExecution.effortLevel, 'persistent')

    for (const badExec of [
      { agentId: 'main', effortLevel: 'persistent', persistentLimits: { minutes: 0, tokens: 50_000 } },
      { agentId: 'main', effortLevel: 'high', persistentLimits: { minutes: 10, tokens: 50_000 } },
    ]) {
      response = { ok: true, detail: { ...baseDetail, requestedExecution: badExec } }
      await assert.rejects(client().detail(owner, 'item-swarm'), PromptQueueClientError)
    }
  })
})
