import { describe, expect, test } from 'bun:test'
import { createLinkedTransportPair } from '../transport/InProcessTransport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'

describe('InProcessTransport', () => {
  test('delivers requests and responses asynchronously to the opposite endpoint', async () => {
    const [client, server] = createLinkedTransportPair()
    const requests: JSONRPCMessage[] = []
    const responses: JSONRPCMessage[] = []
    server.onmessage = msg => requests.push(msg)
    client.onmessage = msg => responses.push(msg)

    const request: JSONRPCMessage = {
      jsonrpc: '2.0',
      method: 'test',
      params: {},
      id: 1,
    }
    const sent = client.send(request)
    expect(requests).toEqual([])
    await sent
    expect(requests).toEqual([request])
    expect(responses).toEqual([])

    const response: JSONRPCMessage = {
      jsonrpc: '2.0',
      result: { value: 42 },
      id: 1,
    }
    const replied = server.send(response)
    expect(responses).toEqual([])
    await replied
    expect(responses).toEqual([response])
    expect(requests).toEqual([request])
  })

  test('close triggers onclose on both sides', async () => {
    const [client, server] = createLinkedTransportPair()

    let clientClosed = false
    let serverClosed = false
    client.onclose = () => {
      clientClosed = true
    }
    server.onclose = () => {
      serverClosed = true
    }

    await client.close()

    expect(clientClosed).toBe(true)
    expect(serverClosed).toBe(true)
  })

  test('close is idempotent', async () => {
    const [client] = createLinkedTransportPair()

    let closeCount = 0
    client.onclose = () => {
      closeCount++
    }

    await client.close()
    await client.close()

    expect(closeCount).toBe(1)
  })

  test('send after close throws', async () => {
    const [client] = createLinkedTransportPair()
    await client.close()

    await expect(
      client.send({ jsonrpc: '2.0', method: 'test' }),
    ).rejects.toThrow('Transport is closed')
  })
})
