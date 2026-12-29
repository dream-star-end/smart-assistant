import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MAX_SKILL_DESCRIPTION_LENGTH } from '@openclaude/storage'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

test('OCV5-759 real MCP advertises on-demand discovery and serves baseline skills with valid metadata', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'oc-prompt-cleanup-'))
  // No live credentials, user memories, model calls, or production gateway.
  const transport = new StdioClientTransport({
    command: join(root, 'node_modules/.bin/tsx'),
    args: ['packages/mcp-memory/src/index.ts'],
    cwd: root,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      OPENCLAUDE_HOME: home,
      OPENCLAUDE_AGENT_ID: 'main',
      OPENCLAUDE_GATEWAY_PORT: '9',
      OPENCLAUDE_BASELINE_SKILLS_DIR: join(root, 'packages/commercial/agent-sandbox/ccb-baseline/skills'),
    },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'prompt-cleanup-test', version: '1.0.0' }, { capabilities: {} })
  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    const list = tools.find((tool) => tool.name === 'skill_list')!
    assert.ok(list)
    assert.match(list.description!, /inventory or catalog audit/)
    assert.doesNotMatch(list.description!, /Always check this first|Token-cheap/)
    assert.match(list.description!, /skill_search/)
    assert.match(list.description!, /skill_view/)

    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args })
      assert.notEqual(result.isError, true, JSON.stringify(result))
      const content = result.content as Array<{ type: string; text?: string }>
      return content.filter((item) => item.type === 'text').map((item) => item.text ?? '').join('\n')
    }
    const catalog = await call('skill_list', {})
    const headings = (text: string) => [...text.matchAll(/^### (\S+)/gm)].map(match => match[1])
    const roots = headings(catalog)
    // The inventory lists roots only. A topic must still be discoverable by
    // task, reachable from its visible parent and readable by its original name.
    for (const [name, query, parent] of [
      ['coding-suite', '编程', 'coding-suite'],
      ['scientific-figures', '科学示意图', 'document-writing'],
      ['skill-authoring', '技能', 'platform-guide'],
      ['skill-authoring', 'skill', 'platform-guide'],
      ['blog-writer', '经验稿', 'platform-guide'],
    ] as const) {
      assert.ok(roots.includes(parent), `missing root: ${parent}`)
      const results = await call('skill_search', { query, limit: 25 })
      assert.ok(headings(results).includes(name), `${query} must discover ${name}`)
      if (parent !== name) {
        assert.ok(!roots.includes(name), `topic listed as root: ${name}`)
        const index = await call('skill_search', { query: parent, limit: 1 })
        assert.ok(index.includes('On demand (skill_view by name):') && index.includes(name), `${parent} → ${name}`)
      }
      const viewed = await call('skill_view', { name })
      assert.match(viewed, new RegExp(`^name: ${name}$`, 'm'))
      const description = viewed.match(/^description: (.+)$/m)?.[1]
      assert.ok(description && description.length <= MAX_SKILL_DESCRIPTION_LENGTH, `${name}: missing or oversized trigger metadata`)
      if (name === 'scientific-figures') {
        for (const rule of ['oc-figcheck', '--spec', '--backend pptx', '最多 3 轮', '严禁']) {
          assert.ok(viewed.includes(rule), `figure body must retain ${rule}`)
        }
      }
      if (name === 'coding-suite') {
        assert.ok(viewed.includes('仓库强制门禁'))
        assert.ok(viewed.includes('本次改动引入'))
        assert.ok(viewed.includes('不改测试让它假过'))
      }
    }
    assert.ok(!roots.includes('skill-search'))
    const legacy = await call('skill_search', { query: 'skill-search', limit: 1 })
    assert.deepEqual(headings(legacy), ['skill-authoring'])
    assert.equal(await call('skill_view', { name: 'skill-search' }), await call('skill_view', { name: 'skill-authoring' }))
    assert.doesNotMatch(catalog, /blog_draft/)
    const blog = await call('skill_search', { query: 'blog-writer', limit: 1 })
    assert.match(blog, /blog_draft 正文用 body/)
    const protocol = await call('skill_view', { name: 'blog-writer', subfile: 'references/ui-blog.md' })
    assert.match(protocol, /blog_draft/)
  } finally {
    await client.close()
    await rm(home, { recursive: true, force: true })
  }
})
