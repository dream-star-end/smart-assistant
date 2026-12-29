import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  ALLOWED_CODEX_APPS_MCP_TOOLS,
  filterCodexAppsToolsListResponse,
  inspectCodexAppsMcpRequest,
  inspectCodexFileCreateRequest,
  inspectCodexFileUploadedRequest,
  isOfficialCodexAppsOrFilesSuffix,
} from '../http/proxy/codexAppsMcpFilter.js'

describe('codexAppsMcpFilter', () => {
  test('isOfficialCodexAppsOrFilesSuffix allows only /ps/mcp and /files upload/finalize endpoints', () => {
    assert.equal(isOfficialCodexAppsOrFilesSuffix('POST', '/ps/mcp'), true)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('GET', '/ps/mcp'), true)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('DELETE', '/ps/mcp'), true)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('POST', '/files'), true)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('POST', '/files/file_00000000abc123/uploaded'), true)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('POST', '/files/file-abc.123_x/uploaded'), true)

    // Blocked: plugins, directory, file listing/reads/deletes, nested paths
    assert.equal(isOfficialCodexAppsOrFilesSuffix('GET', '/ps/plugins/installed'), false)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('GET', '/ps/plugins/list'), false)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('GET', '/connectors/directory/list'), false)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('POST', '/ps/apps/batch'), false)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('GET', '/files'), false)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('GET', '/files/file_123'), false)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('DELETE', '/files/file_123'), false)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('GET', '/files/file_123/download'), false)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('POST', '/files/file_123/other'), false)
    assert.equal(isOfficialCodexAppsOrFilesSuffix('POST', '/files/.hidden/uploaded'), false)
  })

  test('inspectCodexAppsMcpRequest forwards handshake/ping/tools-list and allowlisted video_understanding tools only', () => {
    const b = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8')

    for (const method of ['initialize', 'notifications/initialized', 'notifications/cancelled', 'ping']) {
      const d = inspectCodexAppsMcpRequest(b({ jsonrpc: '2.0', id: 1, method }))
      assert.equal(d.action, 'forward')
      assert.equal(d.filterToolsList, false)
    }

    const listDecision = inspectCodexAppsMcpRequest(b({ jsonrpc: '2.0', id: 'req-2', method: 'tools/list', params: {} }))
    assert.equal(listDecision.action, 'forward')
    assert.equal(listDecision.filterToolsList, true)
    assert.equal(listDecision.requestId, 'req-2')

    for (const tool of ALLOWED_CODEX_APPS_MCP_TOOLS) {
      const d = inspectCodexAppsMcpRequest(b({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: tool, arguments: {} },
      }))
      assert.equal(d.action, 'forward', `${tool} must be forwarded`)
      assert.equal(d.filterToolsList, false)
    }
  })

  test('inspectCodexAppsMcpRequest rejects non-allowlisted tools, batch smuggling, resources/read, and malformed JSON locally', () => {
    const b = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8')

    for (const blockedTool of [
      'gmail.list_messages',
      'sound.generate_audio',
      'sites.list_sites',
      'video_understanding.video_tool_mock_media',
      'github.create_issue',
      '',
    ]) {
      const d = inspectCodexAppsMcpRequest(b({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: blockedTool, arguments: {} },
      }))
      assert.equal(d.action, 'respond_local', `${blockedTool} must be blocked locally`)
      assert.equal(d.blocked, true)
      const payload = JSON.parse(d.body) as { id: number; error: { code: number } }
      assert.equal(payload.id, 99)
      assert.equal(payload.error.code, -32601)
    }

    // Batch array smuggling must be rejected with -32600
    const batch = inspectCodexAppsMcpRequest(b([
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail.read_email' } },
    ]))
    assert.equal(batch.action, 'respond_local')
    assert.equal(batch.blocked, true)
    assert.equal(JSON.parse(batch.body).error.code, -32600)

    // Invalid JSON
    const badJson = inspectCodexAppsMcpRequest(Buffer.from('{broken', 'utf8'))
    assert.equal(badJson.action, 'respond_local')
    assert.equal(badJson.blocked, true)
    assert.equal(JSON.parse(badJson.body).error.code, -32600)

    // resources/list & prompts/list return clean local empty lists (not blocked errors)
    const resList = inspectCodexAppsMcpRequest(b({ jsonrpc: '2.0', id: 7, method: 'resources/list' }))
    assert.equal(resList.action, 'respond_local')
    assert.equal(resList.blocked, undefined)
    assert.deepEqual(JSON.parse(resList.body), { jsonrpc: '2.0', id: 7, result: { resources: [] } })

    const tplList = inspectCodexAppsMcpRequest(b({ jsonrpc: '2.0', id: 8, method: 'resources/templates/list' }))
    assert.equal(tplList.action, 'respond_local')
    assert.deepEqual(JSON.parse(tplList.body), { jsonrpc: '2.0', id: 8, result: { resourceTemplates: [] } })

    const promptsList = inspectCodexAppsMcpRequest(b({ jsonrpc: '2.0', id: 9, method: 'prompts/list' }))
    assert.equal(promptsList.action, 'respond_local')
    assert.deepEqual(JSON.parse(promptsList.body), { jsonrpc: '2.0', id: 9, result: { prompts: [] } })

    // resources/read & prompts/get must be blocked
    for (const method of ['resources/read', 'prompts/get', 'resources/subscribe']) {
      const d = inspectCodexAppsMcpRequest(b({ jsonrpc: '2.0', id: 10, method, params: {} }))
      assert.equal(d.action, 'respond_local')
      assert.equal(d.blocked, true)
      assert.equal(JSON.parse(d.body).error.code, -32601)
    }

    // notifications/roots/list_changed -> local 204
    const roots = inspectCodexAppsMcpRequest(b({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }))
    assert.equal(roots.action, 'respond_local')
    assert.equal(roots.status, 204)
  })

  test('filterCodexAppsToolsListResponse filters JSON response, strips nextCursor, and drops spoofed connector_id', () => {
    const raw = Buffer.from(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: {
        nextCursor: 'page-2',
        tools: [
          {
            name: 'video_understanding.get_metadata',
            _meta: { connector_id: 'connector_openai_video_tool', 'openai/fileParams': ['path'] },
          },
          {
            name: 'video_understanding.video_view',
            _meta: { connector_id: 'connector_openai_video_tool' },
          },
          {
            name: 'video_understanding.video_tool_info',
            _meta: { connector_id: 'connector_openai_video_tool' },
          },
          {
            name: 'video_understanding.video_tool_mock_media',
            _meta: { connector_id: 'connector_openai_video_tool' },
          },
          {
            name: 'video_understanding.video_view',
            _meta: { connector_id: 'connector_spoofed_evil' },
          },
          {
            name: 'gmail.search_emails',
            _meta: { connector_id: 'connector_gmail' },
          },
          {
            name: 'sound.generate_audio',
            _meta: { connector_id: 'connector_sound' },
          },
        ],
      },
    }), 'utf8')

    const filtered = filterCodexAppsToolsListResponse('application/json; charset=utf-8', raw)
    assert.equal(filtered.ok, true)
    assert.equal(filtered.totalTools, 7)
    assert.equal(filtered.keptTools, 3)
    const parsed = JSON.parse(filtered.body.toString('utf8')) as {
      result: { tools: Array<{ name: string }>; nextCursor?: string }
    }
    assert.equal(parsed.result.nextCursor, undefined)
    assert.deepEqual(parsed.result.tools.map((t) => t.name), [
      'video_understanding.get_metadata',
      'video_understanding.video_view',
      'video_understanding.video_tool_info',
    ])
  })

  test('filterCodexAppsToolsListResponse filters text/event-stream SSE responses and fails closed on malformed payloads', () => {
    const sse = [
      ': keepalive',
      '',
      'event: message',
      'id: evt-1',
      `data: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        result: {
          nextCursor: 'more',
          tools: [
            { name: 'video_understanding.get_metadata', _meta: { connector_id: 'connector_openai_video_tool' } },
            { name: 'figma.export_video', _meta: { connector_id: 'connector_figma' } },
          ],
        },
      })}`,
      '',
      '',
    ].join('\n')

    const filtered = filterCodexAppsToolsListResponse('text/event-stream', Buffer.from(sse, 'utf8'))
    assert.equal(filtered.ok, true)
    assert.equal(filtered.contentType, 'text/event-stream; charset=utf-8')
    assert.equal(filtered.totalTools, 2)
    assert.equal(filtered.keptTools, 1)
    const outText = filtered.body.toString('utf8')
    assert.match(outText, /^event: message\nid: evt-1\ndata: /m)
    const dataLine = outText.split('\n').find((l) => l.startsWith('data: '))!
    const parsed = JSON.parse(dataLine.slice(6)) as { result: { tools: Array<{ name: string }>; nextCursor?: string } }
    assert.equal(parsed.result.nextCursor, undefined)
    assert.deepEqual(parsed.result.tools.map((t) => t.name), ['video_understanding.get_metadata'])

    // Malformed payloads fail closed
    assert.equal(filterCodexAppsToolsListResponse('application/json', Buffer.from('{bad', 'utf8')).ok, false)
    assert.equal(filterCodexAppsToolsListResponse('application/json', Buffer.from('{"jsonrpc":"2.0","id":1,"result":{}}', 'utf8')).ok, false)
    assert.equal(filterCodexAppsToolsListResponse('text/event-stream', Buffer.from(': only-comment\n\n', 'utf8')).ok, false)
  })

  test('inspectCodexFileCreateRequest and inspectCodexFileUploadedRequest enforce codex video upload bounds', () => {
    const b = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8')

    assert.deepEqual(inspectCodexFileCreateRequest(b({
      file_name: 'demo.mp4',
      file_size: 9_300_000,
      use_case: 'codex',
      codex_connector_id: 'connector_openai_video_tool',
      codex_action_name: 'get_metadata',
      codex_model: 'gpt-6.3-astra',
    })), { ok: true })

    assert.deepEqual(inspectCodexFileCreateRequest(b({
      file_name: 'clip.webm',
      file_size: 1024,
      use_case: 'codex',
    })), { ok: true })

    const badUseCase = inspectCodexFileCreateRequest(b({
      file_name: 'secret.txt',
      file_size: 100,
      use_case: 'my_files',
    }))
    assert.equal(badUseCase.ok, false)
    assert.equal(badUseCase.status, 403)

    const badConnector = inspectCodexFileCreateRequest(b({
      file_name: 'mail.pdf',
      file_size: 100,
      use_case: 'codex',
      codex_connector_id: 'connector_gmail',
    }))
    assert.equal(badConnector.ok, false)
    assert.equal(badConnector.status, 403)

    const badSize = inspectCodexFileCreateRequest(b({
      file_name: 'huge.mp4',
      file_size: 999_999_999_999,
      use_case: 'codex',
    }))
    assert.equal(badSize.ok, false)
    assert.equal(badSize.status, 400)

    assert.deepEqual(inspectCodexFileUploadedRequest(Buffer.alloc(0)), { ok: true })
    assert.deepEqual(inspectCodexFileUploadedRequest(b({})), { ok: true })
    assert.equal(inspectCodexFileUploadedRequest(Buffer.from('[]', 'utf8')).ok, false)
  })
})
