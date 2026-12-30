/** Plugin list (read) and enable/disable toggle (medium-risk L2 write via user_preferences). */
import { z } from 'zod'
import type { SystemActionExecution } from '@openclaude/storage'
import type { SystemActionResult } from '@openclaude/protocol'
import type { QueryRunner } from '../db/queries.js'
import { isPluginAvailable } from '../plugins/catalogPolicy.js'
import { defaultOffPlugins, disabledPluginSet, effectiveDisabledPlugins } from '../plugins/enablement.js'
import { localPluginsForUser, type LocalPlugin } from '../plugins/localPlugins.js'
import type { PluginRuntimeFacade } from '../plugins/runtime.js'
import { getVersionedPreferences, patchPreferences, PreferencesError, type Preferences } from '../user/preferences.js'
import { withPgActionReceipt } from './pgReceipts.js'
import { SystemOperationRejected, type SystemActor, type SystemOperation } from './operations.js'

const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
const emptySchema = z.object({}).strict()
const toggleInput = z.object({ slug: slugSchema, enabled: z.boolean() }).strict()
const toggleFrozen = z.object({
  slug: slugSchema,
  enabled: z.boolean(),
  disabled_plugins: z.array(slugSchema).max(200),
  enabled_plugins: z.array(slugSchema).max(200),
}).strict()

export interface PluginOperationDeps {
  authorize(actor: SystemActor): Promise<void>
  pluginRuntime?: Pick<PluginRuntimeFacade, 'management'>
  localPlugins?: (userId: string) => Promise<LocalPlugin[]>
  disabledSet?: (userId: string) => Promise<ReadonlySet<string>>
  defaultOff?: () => ReadonlySet<string>
  isAvailable?: (slug: string) => boolean
  readPrefs?: typeof getVersionedPreferences
  writePrefs?: typeof patchPreferences
  effect?: (actor: SystemActor, execution: SystemActionExecution, work: (runner: QueryRunner) => Promise<SystemActionResult>) => Promise<SystemActionResult>
}

function computeNextPluginLists(
  prefs: Pick<Preferences, 'disabled_plugins' | 'enabled_plugins'>,
  slug: string,
  enabled: boolean,
  defaultOff: ReadonlySet<string>,
): { disabled_plugins: string[]; enabled_plugins: string[] } {
  const disabled = new Set(prefs.disabled_plugins ?? [])
  const optedIn = new Set(prefs.enabled_plugins ?? [])
  if (enabled) {
    disabled.delete(slug)
    if (defaultOff.has(slug)) optedIn.add(slug)
  } else {
    disabled.add(slug)
    optedIn.delete(slug)
  }
  return {
    disabled_plugins: [...disabled].sort(),
    enabled_plugins: [...optedIn].sort(),
  }
}

export function pluginOperations(deps: PluginOperationDeps): SystemOperation[] {
  const localPlugins = deps.localPlugins ?? (uid => localPluginsForUser(uid))
  const disabledSet = deps.disabledSet ?? (uid => disabledPluginSet(uid))
  const defaultOff = deps.defaultOff ?? (() => defaultOffPlugins())
  const isAvailable = deps.isAvailable ?? isPluginAvailable
  const readPrefs = deps.readPrefs ?? getVersionedPreferences
  const writePrefs = deps.writePrefs ?? patchPreferences
  const effect = deps.effect ?? withPgActionReceipt

  return [
    {
      id: 'plugins.list', version: 1, topic: 'plugins', title: '查看插件与连接器状态',
      executor: 'master', effect: 'read', roles: ['user', 'admin'],
      schema: emptySchema, input: {}, authorize: deps.authorize,
      read: async actor => {
        const [locals, disabled, runtimeMgmt] = await Promise.all([
          localPlugins(actor.userId),
          disabledSet(actor.userId),
          deps.pluginRuntime ? deps.pluginRuntime.management(Number(actor.userId)) : Promise.resolve({ catalog: [], accounts: [] }),
        ])
        const accountCounts = new Map<string, { total: number; active: number }>()
        for (const acc of runtimeMgmt.accounts) {
          const cur = accountCounts.get(acc.provider) ?? { total: 0, active: 0 }
          cur.total += 1
          if (acc.status === 'active') cur.active += 1
          accountCounts.set(acc.provider, cur)
        }
        return {
          local_plugins: locals.map(p => ({
            slug: p.name,
            title: p.displayName,
            description: p.description,
            enabled: p.enabled,
            default_enabled: p.defaultEnabled,
          })),
          runtime_plugins: runtimeMgmt.catalog.map(c => ({
            slug: c.slug,
            name: c.label,
            description: c.description,
            plugin_type: c.pluginType,
            installed: c.installed,
            available: c.available,
            enabled: !disabled.has(c.slug),
            connected_accounts: accountCounts.get(c.slug)?.active ?? 0,
            total_accounts: accountCounts.get(c.slug)?.total ?? 0,
          })),
          disabled_slugs: [...disabled].sort(),
        }
      },
    },
    {
      id: 'plugins.toggle', version: 1, topic: 'plugins', title: '启用或停用插件',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      uiRefresh: ['plugins', 'preferences'],
      schema: toggleInput, frozenSchema: toggleFrozen,
      input: { slug: 'plugin slug from plugins.list', enabled: 'boolean (true = enable, false = disable)' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        const parsed = toggleInput.parse(raw)
        if (!isAvailable(parsed.slug)) throw new SystemOperationRejected('NOT_FOUND')
        const snap = await readPrefs(actor.userId)
        const offSet = defaultOff()
        const currentlyDisabled = effectiveDisabledPlugins(snap.prefs, offSet).has(parsed.slug)
        const nextLists = computeNextPluginLists(snap.prefs, parsed.slug, parsed.enabled, offSet)
        return {
          args: { slug: parsed.slug, enabled: parsed.enabled, ...nextLists },
          expectedVersion: snap.version,
          resourceKey: `preferences:${actor.userId}`,
          preview: {
            title: parsed.enabled ? '启用插件' : '停用插件',
            description: '调整本人账号的插件启用开关，不卸载插件，也不修改第三方账号授权。',
            scope: `插件 ${parsed.slug}`,
            before: [{ label: `插件 ${parsed.slug}`, value: currentlyDisabled ? '已停用' : '已启用' }],
            after: [{ label: `插件 ${parsed.slug}`, value: parsed.enabled ? '已启用' : '已停用' }],
            consequences: [
              parsed.enabled ? '启用后新回合中 AI 可调用该插件（若需第三方授权仍需在插件页完成绑定）。' : '停用后新回合将不再调用该插件；已绑定的账号授权不会自动撤销。',
              '其他设备修改账号偏好后需重新确认。',
            ],
            price: { kind: 'none', label: '开关插件不收费' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor)
        const args = toggleFrozen.parse(execution.args)
        if (!isAvailable(args.slug)) throw new SystemOperationRejected('NOT_FOUND')
        if (!execution.expectedVersion) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => {
        if (!execution.expectedVersion) throw new SystemOperationRejected('CONFLICT')
        return effect(actor, execution, async runner => {
          const args = toggleFrozen.parse(execution.args)
          try {
            await writePrefs(
              actor.userId,
              { disabled_plugins: args.disabled_plugins, enabled_plugins: args.enabled_plugins },
              execution.expectedVersion!,
              actor.role,
              runner,
            )
            return {
              completion: 'done',
              summary: args.enabled ? `已启用插件「${args.slug}」。` : `已停用插件「${args.slug}」。`,
              effectReference: `plugin:${args.slug}`,
            }
          } catch (e) {
            if (e instanceof PreferencesError && e.code !== 'INTERNAL') {
              throw new SystemOperationRejected(e.code === 'VALIDATION' ? 'INVALID_INPUT' : e.code)
            }
            throw e
          }
        })
      },
    },
  ]
}
