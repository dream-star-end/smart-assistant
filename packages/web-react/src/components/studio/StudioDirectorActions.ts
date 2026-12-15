import { useLayoutEffect, useRef, useState } from 'react'

import { studioApi, studioErrorText } from '../../lib/studio/api'
import { studioPause } from '../../lib/studio/pause'
import { layoutKey } from './StudioCanvasLayout'
import type { StudioDirectorProps } from './StudioDirector'
import { directorReferences } from './StudioDirectorReferences'
import { shotNumber } from './StudioDirectorModel'

interface Receipt {
  references: string
  accepted: string[]
  errors: string[]
}

// Only unsent text, never selection IDs, receipts or credentials. Opaque identity stays in memory.
function readDraft(key: string | null) {
  try {
    const text = key && sessionStorage.getItem(key)
    return text && text.length <= 2000 ? text : ''
  } catch {
    return ''
  }
}

function cacheDraft(key: string | null, value: string) {
  if (!key) return
  try {
    if (value) sessionStorage.setItem(key, value)
    else sessionStorage.removeItem(key)
  } catch {
    // Private mode or a full tab store must not disable editing.
  }
}

export function useDirectorActions(props: StudioDirectorProps, epoch: number, closed: boolean) {
  const { auth, view, selected } = props
  const { project } = view
  const pause = studioPause(project, view.events)
  const scope = layoutKey(auth.snapshot().token, project.id)
  const draftKey = scope ? scope + ':director-text' : null
  const [draft, setDraft] = useState(() => readDraft(draftKey))
  const [restored, setRestored] = useState(Boolean(draft))
  const [lastReceipt, setReceipt] = useState<Receipt>()
  const suffix = directorReferences(props.references)
  const receipt = lastReceipt?.references === suffix ? lastReceipt : undefined
  const [busy, setBusy] = useState<'send' | 'continue' | null>(null)
  const [resumeError, setResumeError] = useState('')
  const owner = useRef<symbol | null>(null)
  const latest = useRef(props)
  useLayoutEffect(() => {
    latest.current = props
  })
  // The parent keys the subtree by project and identity. A final status cancels
  // outstanding work but preserves the text for the user to copy.
  useLayoutEffect(() => {
    if (closed) {
      owner.current = null
      setBusy(null)
    }
  }, [closed])
  useLayoutEffect(
    () => () => {
      owner.current = null
    },
    [],
  )

  const ids = [...new Set(selected)]
  const targets = ids.filter((id) => !receipt?.accepted.includes(id))
  const text = draft.trim() + suffix
  const invalid = !!props.missingReference || ids.some((id) => !view.shots.some((s) => s.id === id))
  const canSend =
    !closed &&
    !busy &&
    draft.trim() &&
    text.length <= 2000 &&
    !invalid &&
    (!ids.length || targets.length > 0)

  async function run(action: 'send' | 'continue') {
    if (closed || owner.current || auth.snapshot().epoch !== epoch) return
    if (action === 'send' ? !canSend : !pause) return
    const token = Symbol()
    owner.current = token
    const current = () =>
      owner.current === token &&
      auth.snapshot().epoch === epoch &&
      latest.current.auth === auth &&
      latest.current.view.project.id === project.id
    setBusy(action)
    setResumeError('')
    try {
      if (action === 'continue' && pause) {
        try {
          if (pause.action === 'approve') await studioApi.approve(auth, project.id)
          else await studioApi.transition(auth, project.id, 'resume')
        } catch (err) {
          if (current()) setResumeError(studioErrorText(err))
          return
        }
        if (current()) latest.current.onReload()
        return
      }

      // Once dispatched it is no longer an unsent draft. Avoid replay after partial delivery.
      cacheDraft(draftKey, '')
      setRestored(false)
      // Freeze this batch. Canvas selection may change while requests are in flight.
      // Sequential dispatch lets us stop at the next shot on project/identity changes.
      const accepted = [...(receipt?.accepted ?? [])]
      const failed: string[] = []
      const errors: string[] = []
      let delivered = false
      for (const id of ids.length ? targets : [undefined]) {
        if (!current()) return
        const shot = view.shots.find((s) => s.id === id)
        if (id && !latest.current.view.shots.some((s) => s.id === id)) {
          failed.push(id)
          errors.push(`${shot ? shotNumber(shot.ordinal) : '镜头'} 已移除，未发送`)
          continue
        }
        try {
          if (id) await studioApi.sendDirectorMessage(auth, project.id, text, id)
          else await studioApi.sendDirectorMessage(auth, project.id, text)
          if (!current()) return
          delivered = true
          if (id) accepted.push(id)
        } catch (err) {
          if (!current()) return
          if (id) failed.push(id)
          errors.push((shot ? `${shotNumber(shot.ordinal)}：` : '') + studioErrorText(err))
        }
      }
      if (!current()) return
      setReceipt(errors.length ? { accepted, errors, references: suffix } : undefined)
      if (!errors.length) setDraft('')
      // Never overwrite a newer canvas selection. The receipt still excludes delivered
      // IDs from retries, even before the controlled selection has re-rendered.
      const liveSelection = new Set(latest.current.selected)
      if (
        failed.length &&
        delivered &&
        suffix === directorReferences(latest.current.references) &&
        ids.length === liveSelection.size &&
        ids.every((id) => liveSelection.has(id))
      ) {
        latest.current.onSelect(failed)
      }
      if (current() && delivered) latest.current.onReload()
    } finally {
      if (current()) setBusy(null)
      if (owner.current === token) owner.current = null
    }
  }

  return {
    tooLong: text.length > 2000,
    ids,
    pause,
    draft,
    restored,
    invalid,
    busy,
    receipt,
    resumeError,
    canSend: Boolean(canSend),
    send: () => run('send'),
    resume: () => run('continue'),
    edit(value: string) {
      if (value.trim() !== draft.trim()) setReceipt(undefined)
      setRestored(false)
      cacheDraft(draftKey, value)
      setDraft(value)
    },
  }
}
