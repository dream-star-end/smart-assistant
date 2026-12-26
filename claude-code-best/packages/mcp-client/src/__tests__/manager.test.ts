import { describe, expect, test, mock } from 'bun:test'
import { createMcpManager } from '../manager.js'
import type { McpManager } from '../manager.js'
import type { McpClientDependencies } from '../interfaces.js'
import type {
  ScopedMcpServerConfig,
  MCPServerConnection,
  ConnectedMCPServer,
} from '../types.js'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'

function createMockDeps(): McpClientDependencies {
  return {
    logger: {
      debug: mock(() => {}),
      info: mock(() => {}),
      warn: mock(() => {}),
      error: mock(() => {}),
    },
    httpConfig: {
      getUserAgent: () => 'test-agent/1.0',
      getSessionId: () => 'test-session',
    },
  }
}

describe('createMcpManager', () => {
  test('creates a manager instance', () => {
    const manager = createMcpManager(createMockDeps())
    expect(manager).toBeDefined()
    expect(manager.getConnections).toBeTypeOf('function')
    expect(manager.connect).toBeTypeOf('function')
    expect(manager.disconnect).toBeTypeOf('function')
    expect(manager.getTools).toBeTypeOf('function')
    expect(manager.getAllTools).toBeTypeOf('function')
    expect(manager.callTool).toBeTypeOf('function')
    expect(manager.on).toBeTypeOf('function')
    expect(manager.off).toBeTypeOf('function')
  })

  test('connect throws if connectFn not set', async () => {
    const manager = createMcpManager(createMockDeps())
    await expect(
      manager.connect('test', { command: 'npx', args: [] }),
    ).rejects.toThrow('connectFn not set')
  })

  test('connect calls connectFn and emits connected event', async () => {
    const manager = createMcpManager(createMockDeps()) as any
    let connectedEvent: string | null = null
    manager.on('connected', (name: string) => {
      connectedEvent = name
    })

    const mockConnection: ConnectedMCPServer = {
      type: 'connected',
      name: 'test-server',
      client: {
        request: mock(() => Promise.resolve({ tools: [] })),
        onclose: null,
      } as unknown as Client,
      capabilities: {},
      config: {
        command: 'npx',
        args: [],
        scope: 'dynamic',
      } as ScopedMcpServerConfig,
      cleanup: mock(() => Promise.resolve()),
    }

    manager.setConnectFn(
      async (name: string, config: ScopedMcpServerConfig) => {
        expect(name).toBe('test-server')
        expect(config.scope).toBe('dynamic')
        return mockConnection
      },
    )

    const result = await manager.connect('test-server', {
      command: 'npx',
      args: [],
    })
    expect(result.type).toBe('connected')
    expect(connectedEvent as unknown as string).toBe('test-server')
  })

  test('disconnect calls cleanup and emits disconnected', async () => {
    const manager = createMcpManager(createMockDeps()) as any
    let disconnected = false
    manager.on('disconnected', () => {
      disconnected = true
    })

    const mockCleanup = mock(() => Promise.resolve())
    const mockConnection: ConnectedMCPServer = {
      type: 'connected',
      name: 'test-server',
      client: {
        request: mock(() => Promise.resolve({ tools: [] })),
      } as unknown as Client,
      capabilities: {},
      config: {
        command: 'npx',
        args: [],
        scope: 'dynamic',
      } as ScopedMcpServerConfig,
      cleanup: mockCleanup,
    }

    manager.setConnectFn(async () => mockConnection)
    await manager.connect('test-server', { command: 'npx', args: [] })

    await manager.disconnect('test-server')
    expect(mockCleanup).toHaveBeenCalled()
    expect(disconnected).toBe(true)
    expect(manager.getConnections().size).toBe(0)
  })

  test('off removes only the selected error listener on connection failure', async () => {
    const manager = createMcpManager(createMockDeps()) as McpManager & {
      setConnectFn(fn: () => Promise<MCPServerConnection>): void
    }
    const failure = new Error('transport unavailable')
    manager.setConnectFn(async () => {
      throw failure
    })
    const removed = mock((_name: string, _error: Error) => {})
    const retained = mock((_name: string, _error: Error) => {})
    manager.on('error', removed)
    manager.on('error', retained)

    const config = { command: 'npx', args: [] }
    await expect(manager.connect('first', config)).rejects.toThrow(failure)
    expect(removed.mock.calls).toEqual([['first', failure]])
    manager.off('error', removed)
    await expect(manager.connect('second', config)).rejects.toThrow(failure)
    expect(removed.mock.calls).toEqual([['first', failure]])
    expect(retained.mock.calls).toEqual([
      ['first', failure],
      ['second', failure],
    ])
    expect(manager.getConnections().size).toBe(0)
  })

  test('getTools returns empty array for unknown server', () => {
    const manager = createMcpManager(createMockDeps())
    expect(manager.getTools('unknown')).toEqual([])
  })

  test('getAllTools returns empty array initially', () => {
    const manager = createMcpManager(createMockDeps())
    expect(manager.getAllTools()).toEqual([])
  })
})
