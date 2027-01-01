import type { ProviderState } from '../../../lib/studio/types'

interface Stage {
  id: string
  age?: number
  voice?: { id: string; channel: string; style?: string; speed?: number }
}
interface Character extends Stage {
  name: string
  stages?: Stage[]
}

interface Props {
  cast: unknown
  config: Record<string, unknown>
  channels?: ReadonlyMap<string, ProviderState>
  disabled: boolean
  className: string
  onApply: (settings: Record<string, unknown>) => void
}

/** Apply the chosen voice to this line only. Never generate, change the profile or adopt a take. */
export function StudioCastVoice({ cast, config, channels, disabled, className, onApply }: Props) {
  if (!Array.isArray(cast)) return null
  const options = (cast as Character[]).flatMap((role) => {
    if (!role?.name || !role.id) return []
    const stages = Array.isArray(role.stages) && role.stages.length ? role.stages : [null]
    return stages.flatMap((stage) => {
      const voice = stage?.voice ?? role.voice
      if (!voice?.id || !voice.channel) return []
      const ref = stage ? `${role.id}:${stage.id}` : role.id
      const age = stage?.age ?? role.age
      const label = [role.name, age != null ? `${age}岁` : null, stage?.id]
        .filter(Boolean)
        .join(' · ')
      return [{ ref, label, voice, available: channels?.get(voice.channel) === 'ready' }]
    })
  })
  if (!options.length) return null
  const bound = Array.isArray(config.castRefs) ? config.castRefs[0] : undefined
  const active = options.find(
    ({ ref, voice }) =>
      ref === bound &&
      config.channel === voice.channel &&
      (config.voiceId || config.voice) === voice.id,
  )
  return (
    <select
      aria-label="角色声线"
      className={className}
      disabled={disabled}
      value={active?.ref ?? ''}
      title={
        active
          ? [active.label, active.voice.id, config.style].filter(Boolean).join(' · ')
          : '应用已建档角色的声线和表演设置'
      }
      onChange={(event) => {
        const selected = options.find((row) => row.ref === event.target.value && row.available)
        if (!selected) return
        const { channel, id, speed, style } = selected.voice
        onApply({
          castRefs: [selected.ref],
          channel,
          voiceId: id,
          voice: id,
          speed: speed ?? 1,
          style: style ?? '',
          emotion: style ?? '',
        })
      }}
    >
      <option disabled value="">
        {bound ? '声线已变更' : '角色声线'}
      </option>
      {options.map((opt) => (
        <option key={opt.ref} value={opt.ref} disabled={!opt.available}>
          {opt.label}
          {opt.available ? '' : '（通道不可用）'}
        </option>
      ))}
    </select>
  )
}
