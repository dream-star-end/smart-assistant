import { nativeSnapshot, type NativeState } from '@openclaude/protocol/teamCards'
import type { OutboundContentBlock } from '@openclaude/protocol'
import { isNativeReceipt, NativeMembers } from './nativeDelegation.js'

type Tool = { toolName: string; inputJson: unknown; inputPreview: string }
type Frame = Record<string, unknown>

/** Parser-local, side-effect free except for replacing a known tool's snapshot.
 * Does not re-enter assistant handling, pending counters, usage or tool bridges. */
export class NativeTaskProjection {
  private readonly aliases = new Map<string, string>()
  // A task id can be resumed as a different run. A late receipt without
  // run_id is not authoritative when more than one generation is known.
  private readonly runs = new Map<string, string | null>()
  private readonly tasks = new Map<string, NativeMembers>()
  private readonly pending = new Map<string, Frame>()

  constructor(private readonly lookup: (id: string) => Tool | undefined,
              private readonly emit: (block: OutboundContentBlock) => void,
              private readonly messageId?: (id: string) => string) {}

  private patch(id: string, tool: Tool, snapshot: ReturnType<typeof nativeSnapshot>): void {
    if (!snapshot) return
    const prior = nativeSnapshot(tool.inputJson)
    const fromParser = isNativeReceipt((tool.inputJson as { nativeDelegation?: unknown } | null)?.nativeDelegation)
    // CCB tool arguments are model-controlled. A fake, high-revision input
    // must not veto a subsequent trusted task_started / task_notification.
    if ((snapshot.engine !== 'ccb' || fromParser) && prior &&
        (prior.engine !== snapshot.engine || prior.revision >= snapshot.revision)) return
    tool.inputJson = { ...tool.inputJson as object, nativeDelegation: snapshot }
    this.emit({
      kind: 'tool_use', blockId: id, toolName: tool.toolName, partial: false,
      inputJson: tool.inputJson, inputPreview: tool.inputPreview,
      ...(this.messageId ? { messageId: this.messageId(id) } : {}),
    })
  }

  codex(frame: Frame): void {
    if (typeof frame?.id !== 'string') return
    const tool = this.lookup(frame.id)
    const snapshot = nativeSnapshot({ nativeDelegation: frame.snapshot })
    if (tool?.toolName !== 'Agent' || snapshot?.engine !== 'codex' ||
        nativeSnapshot(tool.inputJson)?.engine !== 'codex') return
    this.patch(frame.id, tool, isNativeReceipt(frame.snapshot) ? frame.snapshot : snapshot)
  }

  observed(id: string): void {
    for (const [key, early] of this.pending) {
      if (early.tool_use_id !== id) continue
      this.pending.delete(key)
      this.ccb(early)
    }
  }

  ccb(frame: Frame): void {
    if (frame.parent_tool_use_id || typeof frame.task_id !== 'string' ||
        !frame.task_id.trim() || frame.task_id.length > 256) return
    const task = frame.task_id
    const run = frame.run_id
    if (run != null && (typeof run !== 'string' || !run || run.length > 128)) return
    const known = this.runs.get(task)
    if (run == null && known === null) return
    const key = JSON.stringify([task, run ?? known ?? ''])
    const bound = this.aliases.get(key)
    const id = frame.tool_use_id ?? bound
    if (typeof id !== 'string' || !id || id.length > 256 || (bound && bound !== id)) return
    const tool = this.lookup(id)
    if (tool && !/^(Agent|Task)$/i.test(tool.toolName)) return
    if (!bound && this.aliases.size >= 256) return
    this.aliases.set(key, id)
    if (typeof run === 'string') this.runs.set(task, known === undefined || known === run ? run : null)
    if (!tool) {
      if ((this.pending.size < 64 || this.pending.has(key)) && this.pending.get(key)?.subtype !== 'task_notification') {
        const { subtype, task_id, status, run_id } = frame
        this.pending.set(key, { subtype, tool_use_id: id, task_id, status, run_id })
      }
      return
    }
    let state: NativeState = 'running'
    if (frame.subtype === 'task_notification') {
      switch (frame.status) {
        case 'completed': state = 'completed'; break
        case 'failed': state = 'failed'; break
        case 'stopped': case 'cancelled': state = 'interrupted'; break
        default: state = 'unknown'
      }
    }
    let members = this.tasks.get(id)
    if (!members) this.tasks.set(id, members = new NativeMembers('ccb'))
    if (members.update(key, state)) this.patch(id, tool, members.snapshot())
  }
}
