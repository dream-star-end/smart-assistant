import { captureIdentityAttempt, resolveIdentity } from '../../lib/resolvedIdentity'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadBeforeAll } from '../../test/moduleLoad'
import Markdown from '../MarkdownImpl'
import { ToolCardActionsContext } from '../tool/context'
import { createMemoryAuthSession } from '../../lib/authSession'
import { __resetIntelligentUiForTests } from '../../lib/intelligentUi'
import { useSystemActionCardActions } from '../../hooks/useSystemActionCardActions'
import { useSystemActionReply } from '../composer/useSystemActionReply'
import { uiFencesToMarkdown } from './toMarkdown'
// Warm the actual lazy renderer and client, not the approval or its network calls.
loadBeforeAll(() => Promise.all([import('./IuiBlock'), import('../../lib/api/systemActionsApi')]))

const id = 'b5be0795-e604-45ee-bd8b-a519324b5cf4'
const ref = JSON.stringify({ type: 'system_action', proposalId: id })
const fence = (code: string, language = 'ui') => `\`\`\`${language}\n${code}\n\`\`\``
const prepared = () => ({ id, operationId: 'preferences.update', title: '更改通知', state: 'prepared', executor: 'master',
  createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60000, result: null, previewHash: 'a'.repeat(64),
  preview: { title: '更改通知', description: '后续通知', scope: '当前账号', before: [], after: [], consequences: [], price: { kind: 'none', label: '无费用' }, destructive: false } })
const succeeded = () => ({ ...prepared(), state: 'succeeded', preview: null, result: { summary: '已更新', completion: 'done' } })
const reply = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
function view(source: string, options: { readOnly?: boolean; live?: boolean; provider?: boolean; children?: React.ReactNode } = {}) {
  const auth = createMemoryAuthSession(() => {}, 'fixture-access')
  const input = { authRef: { current: auth }, userId: '765', identity: resolveIdentity(captureIdentityAttempt(auth, auth.snapshot().token), '765'), demo: false, applyPreferences: vi.fn(), setTheme: vi.fn(), onSyncError: vi.fn() }
  function Harness() {
    const { systemActions } = useSystemActionCardActions(input)
    return <ToolCardActionsContext.Provider value={{ systemActions: options.provider === false ? undefined : systemActions }}>
      <Markdown readOnly={options.readOnly} live={options.live}>{source}</Markdown>
      {options.children}
    </ToolCardActionsContext.Provider>
  }
  return render(<Harness />)
}
beforeEach(() => { __resetIntelligentUiForTests({ pref: false }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); __resetIntelligentUiForTests() })
it('a normal user message uses the real card client once, then hands only the receipt ID to the original chat', async () => {
  const source = fence(ref)
  const detail = { ...prepared(), replySessionId: 'web-test', replyAgentId: 'editor' }
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async url => {
    const path = String(url)
    if (path === '/api/me/preferences') return reply({ prefs: { intelligent_ui: false, theme: 'auto' } })
    if (path === '/api/me/system-actions/' + id) return reply(detail)
    if (path.endsWith('/challenge')) { calls.push('challenge'); return reply({ detail, nonce: 'B'.repeat(43) }) }
    if (path.endsWith('/confirm')) { calls.push('confirm'); return reply(succeeded()) }
    throw new Error('Unexpected fixture request')
  }))
  let hook!: ReturnType<typeof useSystemActionReply>
  function TestInput() {
    hook = useSystemActionReply('web-test', 'editor', [{ role: 'assistant', text: source }], '帮我确认', true)
    return hook.banner ?? null
  }
  const notify = vi.fn(() => { calls.push('message'); return true })
  view(source, { children: <TestInput /> })
  await screen.findByRole('button', { name: '查看并确认' })
  expect(hook.armed).toBe(false)
  const input = (isTrusted: boolean, inputType: string) =>
    act(() => hook.onInput({ isTrusted, inputType } as InputEvent, '帮我确认'))
  input(false, 'insertText')
  expect(hook.armed).toBe(false)
  input(true, 'insertFromPaste')
  expect(hook.armed).toBe(true)
  input(false, 'deleteContentBackward')
  expect(hook.armed).toBe(false)
  input(true, 'deleteContentBackward')
  expect(hook.armed).toBe(true)
  input(true, 'deleteWordBackward')
  expect(hook.armed).toBe(true)
  // Ordinary trusted change events without inputType (e.g. IME/voice/paste shims) must not throw and arm cleanly.
  act(() => hook.onInput({ isTrusted: true } as InputEvent, '帮我确认'))
  expect(hook.armed).toBe(true)
  // Clicking "仅发消息" disarms and prevents accidental direct confirmation until user edits again.
  fireEvent.click(screen.getByRole('button', { name: '仅发消息' }))
  expect(hook.armed).toBe(false)
  expect(hook.canSendText('帮我确认')).toBe(false)
  // Voice or `next` bubble click arms explicitly.
  act(() => hook.armText('确认'))
  expect(hook.armed).toBe(true)
  expect(await hook.send(false, notify)).toBe(false)
  expect(calls).toEqual([])
  await act(async () => { expect(await hook.send(true, notify)).toBe(true) })
  expect(calls).toEqual(['challenge', 'confirm', 'message'])
  expect(notify).toHaveBeenCalledExactlyOnceWith(id, 'web-test')
  expect(await screen.findByText('已更新')).toBeVisible()
  expect(hook.armed).toBe(false)
})
it('UI-off real Markdown keeps native approval and sheet, downgrades ordinary UI and confirms exactly once', async () => {
  let committed = false
  const fetcher = vi.fn<typeof fetch>(async (url, options) => {
    const path = String(url)
    if (path.endsWith('/challenge')) return reply({ detail: prepared(), nonce: 'A'.repeat(43) })
    if (path.endsWith('/confirm')) { committed = true; return reply(succeeded()) }
    if (path === '/api/me/preferences') return reply({ prefs: { intelligent_ui: false, theme: 'auto' } })
    if ((options?.method ?? 'GET') === 'GET' && path === `/api/me/system-actions/${id}`) return reply(committed ? succeeded() : prepared())
    throw new Error('Unexpected fixture request')
  })
  vi.stubGlobal('fetch', fetcher)
  const table = fence(JSON.stringify({ type: 'table', columns: ['项目', '状态'], rows: [['可选组件', '普通表格']] }))
  const { container } = view(`${fence(ref)}\n\n${table}`)
  expect(await screen.findByRole('table')).toHaveTextContent('普通表格')
  expect(container.querySelectorAll('.oc-iui')).toHaveLength(1)
  fireEvent.click(await screen.findByRole('button', { name: '查看并确认' }))
  const dialog = await screen.findByRole('dialog')
  expect(fetcher.mock.calls.filter(([url]) => /\/(confirm|deny|reconcile)$/.test(String(url)))).toHaveLength(0)
  expect(committed).toBe(false)
  fireEvent.click(within(dialog).getByRole('button', { name: '确认执行' }))
  await screen.findByText('已更新')
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/confirm'))).toHaveLength(1)
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PATCH')).toBe(false)
})
it.each([
  ['extra field', fence(JSON.stringify({ type: 'system_action', proposalId: id, args: {} }))],
  ['wrong uuid', fence(JSON.stringify({ type: 'system_action', proposalId: 'wrong' }))],
  ['repairable JSON', fence(`{type:'system_action',proposalId:'${id}'}`)],
  ['unclosed fence', `\`\`\`ui\n${ref}`],
  ['partial JSON', `\`\`\`ui\n{"type":"system_action","proposalId":"${id}`],
  ['quoted original fence', fence(ref).split('\n').map(line => `> ${line}`).join('\n')],
])('does not promote %s to an approval or fetch details', async (_name, source) => {
  const fetcher = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetcher)
  view(source)
  await act(async () => {})
  expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
  expect(fetcher).not.toHaveBeenCalled()
})
it.each(['tabs', 'callout'])('downgraded %s body cannot manufacture a nested approval fence', async type => {
  const fetcher = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetcher)
  const embedded = fence(ref, 'UI')
  const block = type === 'tabs' ? { type, tabs: [{ label: '说明', body: embedded }] } : { type, tone: 'info', body: embedded }
  view(fence(JSON.stringify(block)))
  await act(async () => {})
  expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
  expect(fetcher).not.toHaveBeenCalled()
})
it.each([{ readOnly: true }, { live: true }, { provider: false }])('readOnly/streaming/unavailable provider makes no approval request: %j', async options => {
  const fetcher = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetcher)
  view(fence(ref), options)
  await act(async () => {})
  expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
  expect(fetcher).not.toHaveBeenCalled()
})
it.each(['UI', ' ui'])('complete original %s reference follows the same native strict path', async language => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => reply(prepared())))
  view(fence(ref, language))
  await screen.findByRole('button', { name: '查看并确认' })
})
it('default copy/export conversion remains plain JSON; render mode is explicit', () => {
  const source = fence(ref)
  expect(uiFencesToMarkdown(source)).toBe(fence(ref, 'json'))
  expect(uiFencesToMarkdown(source, false, { systemActionReferences: 'preserve' })).toBe(source)
  expect(uiFencesToMarkdown(source, false, { systemActionReferences: 'plain' })).toBe(fence(ref, 'json'))
})
it('enabled ordinary UI and approval still use the existing renderer', async () => {
  __resetIntelligentUiForTests({ pref: true })
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => reply(prepared())))
  view(`${fence(ref)}\n\n${fence(JSON.stringify({ type: 'callout', tone: 'info', body: '原有组件' }))}`)
  await screen.findByRole('button', { name: '查看并确认' })
  expect(screen.getByText('原有组件')).toBeInTheDocument()
})
it.each(['tabs', 'callout'])('entity-encoded %s downgrade cannot manufacture an approval', async type => {
  await import('../../lib/api/systemActionsApi')
  const fetcher = vi.fn<typeof fetch>(async () => reply(prepared()))
  vi.stubGlobal('fetch', fetcher)
  const embedded = `~~~&#117;i\n${ref}\n~~~`
  const block = type === 'tabs' ? { type, tabs: [{ label: '说明', body: embedded }] } : { type, tone: 'info', body: embedded }
  view(fence(JSON.stringify(block), 'UI'))
  await act(async () => { await vi.dynamicImportSettled() })
  expect(fetcher).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
})

it.each([
  ['numeric character reference', `~~~&#117;i\n${ref}\n~~~`],
  ['hex character reference', fence(ref, 'u&#x69;')],
  ['quoted character reference', `> ~~~&#x75;&#105;\n> ${ref}\n> ~~~`],
])('an encoded original language stays noninteractive: %s', async (_name, source) => {
  await import('../../lib/api/systemActionsApi')
  const fetcher = vi.fn<typeof fetch>(async () => reply(prepared()))
  vi.stubGlobal('fetch', fetcher)
  view(source)
  await act(async () => { await vi.dynamicImportSettled() })
  expect(fetcher).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
})

it("direct-applied low-risk receipt in Markdown renders succeeded status and triggers real-time UI sync with GET only", async () => {
  const applyPreferences = vi.fn();
  const refreshSessions = vi.fn();
  const auth = createMemoryAuthSession(() => {}, "fixture-access");
  const receipt = {
    ...succeeded(),
    operationId: "sessions.archive.update",
    title: "归档会话",
    result: { summary: "已归档会话", completion: "done", effectReference: "session:s-42" },
  };
  const fetcher = vi.fn<typeof fetch>(async (url, opts) => {
    if ((opts?.method ?? "GET") === "GET" && String(url) === `/api/me/system-actions/${id}`) {
      return reply(receipt);
    }
    throw new Error(`Unexpected request: ${String(url)}`);
  });
  vi.stubGlobal("fetch", fetcher);

  const input = {
    authRef: { current: auth },
    userId: "765",
    identity: resolveIdentity(captureIdentityAttempt(auth, auth.snapshot().token), "765"),
    demo: false,
    applyPreferences,
    refreshSessions,
    setTheme: vi.fn(),
    onSyncError: vi.fn(),
  };
  function Harness() {
    const { systemActions, sessionsRevision } = useSystemActionCardActions(input);
    return (
      <>
        <output data-testid="sessions-revision">{sessionsRevision}</output>
        <ToolCardActionsContext.Provider value={{ systemActions }}>
          <Markdown>{fence(ref)}</Markdown>
        </ToolCardActionsContext.Provider>
      </>
    );
  }
  render(<Harness />);
  await screen.findByText("已归档会话");
  expect(screen.getByText("已生效")).toBeVisible();
  expect(screen.queryByRole("button", { name: "查看并确认" })).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByTestId("sessions-revision")).toHaveTextContent("1"));
  expect(refreshSessions).toHaveBeenCalledExactlyOnceWith({
    operationId: "sessions.archive.update",
    sessionId: "s-42",
  });
  expect(fetcher.mock.calls.every(([, opts]) => (opts?.method ?? "GET") === "GET")).toBe(true);
});
