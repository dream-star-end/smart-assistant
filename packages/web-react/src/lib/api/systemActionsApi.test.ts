import type { SystemActionDetail } from '@openclaude/protocol/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from '../authSession'
import { createSystemActionsApi, createSystemReceiptObserver } from './systemActionsApi'
const id = 'b5be0795-e604-45ee-bd8b-a519324b5cf4'
const deviceId = 'a5be0795-e604-45ee-bd8b-a519324b5cf4'
const nonce = 'n'.repeat(43)
const hash = 'a'.repeat(64)
function prepared(): SystemActionDetail {
  return { id, operationId: 'preferences.update', title: '更改通知', state: 'prepared', executor: 'master',
    createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60000, result: null, previewHash: hash,
    preview: { title: '更改通知', description: '后续通知', scope: '当前账号', before: [], after: [], consequences: [],
      price: { kind: 'none', label: '无费用' }, destructive: false } }
}
function reply(value: unknown, status = 200): Response { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }) }
function setup() {
  const fetcher = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetcher)
  const auth = createMemoryAuthSession(() => {}, 'fixture-access-a')
  return { auth, fetcher, client: createSystemActionsApi({ auth, currentAuth: () => auth, deviceId }) }
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
describe('first party system approval transport', () => {
  it('fetches frozen details and sends one browser challenge and one explicit confirmation', async () => {
    const { client, fetcher } = setup()
    const d = prepared()
    fetcher.mockResolvedValueOnce(reply(d)).mockResolvedValueOnce(reply({ detail: d, nonce }))
      .mockResolvedValueOnce(reply({ ...d, state: 'succeeded', result: { summary: '已更新', completion: 'done' } }))
    const c = await client.getConfirmation(id)
    const result = await client.confirm(id, { nonce: c.nonce, previewHash: c.detail.previewHash })
    expect(result.state).toBe('succeeded')
    expect(fetcher.mock.calls.map(([url, opts]) => [url, opts?.method])).toEqual([
      [`/api/me/system-actions/${id}`, 'GET'], [`/api/auth/system-actions/${id}/challenge`, 'POST'], [`/api/auth/system-actions/${id}/confirm`, 'POST'],
    ])
    expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toEqual({ deviceId, nonce, previewHash: hash })
    for (const [, opts] of fetcher.mock.calls) {
      expect(opts?.credentials).toBe('include')
      expect(opts?.redirect).toBe('error')
    }
  })
  it.each(['401', 'lost-response'])('consumes the nonce on %s without refresh or automatic replay', async mode => {
    const { client, fetcher } = setup()
    const d = prepared()
    fetcher.mockResolvedValueOnce(reply(d)).mockResolvedValueOnce(reply({ detail: d, nonce }))
    await client.getConfirmation(id)
    if (mode === '401') fetcher.mockResolvedValueOnce(reply({ error: { code: 'UNAUTHORIZED', message: 'expired' } }, 401))
    else fetcher.mockRejectedValueOnce(new Error('synthetic response loss'))
    await expect(client.confirm(id, { nonce, previewHash: hash })).rejects.toThrow()
    await expect(client.confirm(id, { nonce, previewHash: hash })).rejects.toThrow('请重新打开确认')
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(fetcher.mock.calls.some(([url]) => String(url).includes('refresh'))).toBe(false)
  })
  it('rejects a refresh at the same epoch before fetch and after late JSON parsing', async () => {
    const { auth, client, fetcher } = setup()
    let release!: (value: unknown) => void
    const decoded = new Promise<unknown>(resolve => { release = resolve })
    const response = reply(prepared())
    vi.spyOn(response, 'json').mockReturnValue(decoded)
    fetcher.mockResolvedValueOnce(response)
    const pending = client.getDetail(id)
    await vi.waitFor(() => expect(response.json).toHaveBeenCalled())
    auth.commitToken(0, 'fixture-access-b')
    expect(auth.snapshot().epoch).toBe(0)
    release(prepared())
    await expect(pending).rejects.toThrow()
    await expect(client.deny(id)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('rejects another id or malformed preview rather than rendering unverified data', async () => {
    const { client, fetcher } = setup()
    fetcher.mockResolvedValueOnce(reply({ ...prepared(), id: deviceId }))
    await expect(client.getDetail(id)).rejects.toThrow('无法核验')
    fetcher.mockResolvedValueOnce(reply({ ...prepared(), preview: { ...prepared().preview, before: 'invalid' } }))
    await expect(client.getDetail(id)).rejects.toThrow('无法核验')
  })
  it('an optional display synchronization failure cannot change a successful receipt', async () => {
    const { auth, fetcher } = setup()
    const onReceiptError = vi.fn()
    const client = createSystemActionsApi({ auth, currentAuth: () => auth, deviceId,
      onReceipt: async () => { throw new Error('synthetic read failure') }, onReceiptError })
    fetcher.mockResolvedValueOnce(reply({ ...prepared(), state: 'succeeded', result: { summary: '已更新', completion: 'done' } }))
    expect((await client.getResult(id)).state).toBe('succeeded')
    await vi.waitFor(() => expect(onReceiptError).toHaveBeenCalledOnce())
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
it.each(['401', 'lost-response'])('reconcile is one captured request on %s and never reexecutes or refreshes', async mode => {
  const { client, fetcher } = setup()
  if (mode === '401') fetcher.mockResolvedValueOnce(reply({ error: { code: 'UNAUTHORIZED', message: 'expired' } }, 401))
  else fetcher.mockRejectedValueOnce(new Error('synthetic response loss'))
  await expect(client.reconcile(id)).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0]?.[0]).toBe(`/api/auth/system-actions/${id}/reconcile`)
  expect(fetcher.mock.calls[0]?.[1]?.method).toBe('POST')
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({})
})

it('preferences.update receipt uses syncThemeFromServer with pre-fetch timestamp instead of overwriting via setTheme (OCV5-997)', async () => {
  const applyPreferences = vi.fn()
  const setTheme = vi.fn()
  const syncThemeFromServer = vi.fn().mockReturnValue(false)
  const preferencesChanged = vi.fn()
  let resolveSnap!: (v: { theme: 'light' }) => void
  const snapPromise = new Promise<{ theme: 'light' }>((resolve) => { resolveSnap = resolve })
  const observer = createSystemReceiptObserver({
    getClient: async () => ({
      getInboxUnreadCountSnapshot: async () => 0,
      getPreferencesSnapshot: () => snapPromise,
      getSessionMetadataSnapshot: async () => ({ id: 's1', title: 't', pinned: false, archived: false, updatedAt: 0 }),
    }),
    currentUi: () => ({ applyPreferences, setTheme, syncThemeFromServer }),
    preferencesChanged,
    inboxChanged: vi.fn(),
  })
  const before = Date.now()
  const pending = observer(
    { ...prepared(), state: 'succeeded', result: { summary: 'ok', completion: 'done' } },
    { assertCurrent: () => {} },
  )
  resolveSnap({ theme: 'light' })
  await pending
  expect(applyPreferences).toHaveBeenCalledTimes(1)
  expect(setTheme).not.toHaveBeenCalled()
  expect(syncThemeFromServer).toHaveBeenCalledTimes(1)
  expect(syncThemeFromServer.mock.calls[0]?.[0]).toBe('light')
  expect(syncThemeFromServer.mock.calls[0]?.[1]).toBeGreaterThanOrEqual(before)
  expect(preferencesChanged).toHaveBeenCalledTimes(1)
})

describe("riskTier fail-closed decoding and extended receipt observer", () => {
  it.each(["low", "medium", "high"] as const)(
    "accepts valid preview.riskTier=%s",
    async (riskTier) => {
      const { client, fetcher } = setup();
      const d = { ...prepared(), preview: { ...prepared().preview!, riskTier } };
      fetcher.mockResolvedValueOnce(reply(d));
      const actual = await client.getDetail(id);
      expect(actual.preview?.riskTier).toBe(riskTier);
    },
  );

  it.each(["critical", "", 123, null])(
    "rejects invalid preview.riskTier=%j fail-closed",
    async (badTier) => {
      const { client, fetcher } = setup();
      fetcher.mockResolvedValueOnce(
        reply({ ...prepared(), preview: { ...prepared().preview!, riskTier: badTier } }),
      );
      await expect(client.getDetail(id)).rejects.toThrow("无法核验");
    },
  );

  it("rejects non-string result.effectReference fail-closed", async () => {
    const { client, fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      reply({
        ...prepared(),
        state: "succeeded",
        preview: null,
        result: { summary: "ok", completion: "done", effectReference: 42 },
      }),
    );
    await expect(client.getDetail(id)).rejects.toThrow("无法核验");
  });

  it("routes sessions, projects, plugins and remote-mcp receipts to the right refresh bindings", async () => {
    const applyPreferences = vi.fn();
    const setTheme = vi.fn();
    const refreshSessions = vi.fn();
    const refreshProjects = vi.fn();
    const notifyPluginsChanged = vi.fn();
    const preferencesChanged = vi.fn();
    const sessionsChanged = vi.fn();
    const projectsChanged = vi.fn();
    const pluginsChanged = vi.fn();
    const observer = createSystemReceiptObserver({
      getClient: async () => ({
        getInboxUnreadCountSnapshot: async () => 0,
        getPreferencesSnapshot: async () => ({ prefs: { disabled_plugins: ["demo"] } }),
        getSessionMetadataSnapshot: async () => ({
          id: "s1",
          title: "t",
          pinned: false,
          updatedAt: 0,
        }),
      }),
      currentUi: () => ({
        applyPreferences,
        setTheme,
        refreshSessions,
        refreshProjects,
        notifyPluginsChanged,
      }),
      preferencesChanged,
      inboxChanged: vi.fn(),
      sessionsChanged,
      projectsChanged,
      pluginsChanged,
    });

    const ctx = { assertCurrent: () => {} };
    await observer(
      {
        ...prepared(),
        id: "11111111-1111-4111-8111-111111111111",
        operationId: "sessions.archive.update",
        state: "succeeded",
        result: { summary: "已归档", completion: "done", effectReference: "session:sess-1" },
      },
      ctx,
    );
    expect(refreshSessions).toHaveBeenCalledWith({
      operationId: "sessions.archive.update",
      sessionId: "sess-1",
    });
    expect(sessionsChanged).toHaveBeenCalledTimes(1);

    await observer(
      {
        ...prepared(),
        id: "22222222-2222-4222-8222-222222222222",
        operationId: "projects.delete",
        state: "succeeded",
        result: { summary: "已删除项目", completion: "done", effectReference: "project:proj-1" },
      },
      ctx,
    );
    expect(refreshProjects).toHaveBeenCalledWith({
      operationId: "projects.delete",
      projectId: "proj-1",
    });
    expect(refreshSessions).toHaveBeenCalledWith({
      operationId: "projects.delete",
      projectId: "proj-1",
    });
    expect(projectsChanged).toHaveBeenCalledTimes(1);
    expect(sessionsChanged).toHaveBeenCalledTimes(2);

    await observer(
      {
        ...prepared(),
        id: "33333333-3333-4333-8333-333333333333",
        operationId: "plugins.toggle",
        state: "succeeded",
        result: { summary: "已停用插件", completion: "done", effectReference: "plugin:demo" },
      },
      ctx,
    );
    expect(applyPreferences).toHaveBeenCalledTimes(1);
    expect(notifyPluginsChanged).toHaveBeenCalledTimes(1);
    expect(preferencesChanged).toHaveBeenCalledTimes(1);
    expect(pluginsChanged).toHaveBeenCalledTimes(1);

    await observer(
      {
        ...prepared(),
        id: "44444444-4444-4444-8444-444444444444",
        operationId: "mcp.remote.toggle",
        state: "succeeded",
        result: { summary: "已切换 MCP", completion: "done", effectReference: "remote-mcp:srv-1" },
      },
      ctx,
    );
    expect(notifyPluginsChanged).toHaveBeenCalledTimes(2);
    expect(pluginsChanged).toHaveBeenCalledTimes(2);

    await expect(
      observer(
        {
          ...prepared(),
          id: "55555555-5555-4555-8555-555555555555",
          operationId: "sessions.delete",
          state: "succeeded",
          result: { summary: "bad", completion: "done", effectReference: "project:wrong-prefix" },
        },
        ctx,
      ),
    ).rejects.toThrow("无法核验");
  });

  it("decodes valid result.refreshCategories and rejects unknown refreshCategories fail-closed", async () => {
    const { client, fetcher } = setup();
    const okReceipt = {
      ...prepared(),
      state: "succeeded",
      preview: null,
      result: {
        summary: "已撤销密钥",
        completion: "done",
        refreshCategories: ["devapi", "admin"],
      },
    };
    fetcher.mockResolvedValueOnce(reply(okReceipt));
    const parsed = await client.getResult(id);
    expect((parsed.result as { refreshCategories?: string[] } | null)?.refreshCategories).toEqual([
      "devapi",
      "admin",
    ]);

    fetcher.mockResolvedValueOnce(
      reply({
        ...okReceipt,
        result: { summary: "bad", completion: "done", refreshCategories: ["unknown_domain"] },
      }),
    );
    await expect(client.getResult(id)).rejects.toThrow("无法核验");
  });

  it("dispatches protocol refreshCategories directly without needing operationId allowlists", async () => {
    const notifyDevApiChanged = vi.fn();
    const notifyAdminChanged = vi.fn();
    const notifyOrgChanged = vi.fn();
    const notifySkillsChanged = vi.fn();
    const devApiChanged = vi.fn();
    const adminChanged = vi.fn();
    const orgChanged = vi.fn();
    const skillsChanged = vi.fn();
    const observer = createSystemReceiptObserver({
      getClient: async () => ({
        getInboxUnreadCountSnapshot: async () => 0,
        getPreferencesSnapshot: async () => ({ prefs: {} }),
        getSessionMetadataSnapshot: async () => ({
          id: "s1",
          title: "t",
          pinned: false,
          updatedAt: 0,
        }),
      }),
      currentUi: () => ({
        applyPreferences: vi.fn(),
        setTheme: vi.fn(),
        notifyDevApiChanged,
        notifyAdminChanged,
        notifyOrgChanged,
        notifySkillsChanged,
      }),
      preferencesChanged: vi.fn(),
      inboxChanged: vi.fn(),
      devApiChanged,
      adminChanged,
      orgChanged,
      skillsChanged,
    });

    await observer(
      {
        ...prepared(),
        id: "66666666-6666-4666-8666-666666666666",
        operationId: "future.custom.operation",
        state: "succeeded",
        result: {
          summary: "已完成新域操作",
          completion: "done",
          refreshCategories: ["devapi", "org", "skills", "admin"],
        },
      },
      { assertCurrent: () => {} },
    );

    expect(notifyDevApiChanged).toHaveBeenCalledTimes(1);
    expect(devApiChanged).toHaveBeenCalledTimes(1);
    expect(notifyOrgChanged).toHaveBeenCalledTimes(1);
    expect(orgChanged).toHaveBeenCalledTimes(1);
    expect(notifySkillsChanged).toHaveBeenCalledTimes(1);
    expect(skillsChanged).toHaveBeenCalledTimes(1);
    expect(notifyAdminChanged).toHaveBeenCalledTimes(1);
    expect(adminChanged).toHaveBeenCalledTimes(1);
  });
});
