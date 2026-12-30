import type { OutboundContentBlock, SwarmSnapshot } from '@openclaude/protocol'
import type { SegmentRecord, TurnToolEntry } from '../engine/engineEvents.js'

/** A planner is a read-only self-call, not a separate chat turn. Give only its
 * public work the parent's live IDs and the same ordering on the durable tape. */
export class RoundtableLeaderProgress {
  readonly tools = new Map<string, TurnToolEntry>()
  readonly segments: SegmentRecord[] = []
  board?: { arrivedAt: number; eventOrdinal: number }
  private newSegment = true
  private line = ''
  private inPlan = false

  constructor(
    private readonly baseId: string,
    private readonly nextOrdinal: () => number,
    private readonly deliver: (block: OutboundContentBlock) => void,
  ) {}

  private stamp() {
    return { ts: Date.now(), eventOrdinal: this.nextOrdinal() }
  }

  private write(text: string) {
    if (!text) return
    if (this.newSegment) {
      this.segments.push({ index: this.segments.length, text: '', ...this.stamp() })
      this.newSegment = false
    }
    const segment = this.segments[this.segments.length - 1]!
    segment.text += text
    this.deliver({ kind: 'text', text, messageId: `${this.baseId}-s${segment.index}` })
  }

  // Only explicitly public lines may stream. Never forward raw planner JSON,
  // even when the marker, a fence or the object itself straddles chunks.
  private readProgress(delta: string) {
    if (this.inPlan) return
    const boundary = delta.indexOf('{')
    if (boundary >= 0) {
      this.inPlan = true
      delta = delta.slice(0, boundary)
    }
    for (const part of delta.split(/(?<=\n)/)) {
      const before = this.line.length
      this.line += part
      const prefix = /^[ \t]*进展[：:][ \t]*/.exec(this.line)
      if (prefix) this.write(this.line.slice(Math.max(before, prefix[0].length)))
      if (this.line.endsWith('\n')) this.line = ''
    }
  }

  accept(block: OutboundContentBlock) {
    if (this.board || block.kind === 'delegate_progress' || block.parentToolUseId) return
    if (block.kind === 'text') {
      this.readProgress(block.text)
      return
    }
    if (block.kind === 'tool_use' && block.blockId) {
      this.line = ''
      const id = block.blockId
      let tool = this.tools.get(id)
      if (!tool) {
        const stamp = this.stamp()
        tool = {
          toolUseId: id, blockId: id, toolName: block.toolName, inputJson: {}, inputPreview: '',
          output: '', completed: false, isError: false, durationMs: 0, arrivedAt: stamp.ts, ...stamp,
        }
        this.tools.set(id, tool)
        this.newSegment = true
      }
      if (tool.completed) return
      tool.inputPreview = block.inputPreview ?? block.summary ?? tool.inputPreview
      if (block.inputJson !== undefined) tool.inputJson = block.inputJson
      this.deliver({ ...block, messageId: `${this.baseId}-tool-${id}` })
      return
    }
    if (block.kind !== 'tool_result' && block.kind !== 'tool_output_tail') return
    const tool = block.toolUseBlockId && this.tools.get(block.toolUseBlockId)
    if (!tool || tool.completed) return
    if (block.kind === 'tool_result') {
      tool.completed = true
      tool.ts = Date.now()
      tool.durationMs = Math.max(0, tool.ts - tool.arrivedAt)
      tool.output = block.output ?? block.preview ?? ''
      if (block.outputJson !== undefined) tool.outputJson = block.outputJson
      tool.isError = block.isError
    }
    this.deliver(block)
  }

  openBoard(snapshot: SwarmSnapshot) {
    if (this.board) return
    const meta = snapshot.roundtable
    if (meta?.stage === 'opening') {
      const findings = [meta.planningBriefing, meta.planningRationale].filter(Boolean).join('\n\n')
      if (findings) this.write((this.newSegment ? '' : '\n\n') + findings)
    }
    this.board = { arrivedAt: Date.now(), eventOrdinal: this.nextOrdinal() }
  }

  get finalMessageId() {
    return this.segments.length ? `${this.baseId}-s${this.segments.length}` : this.baseId
  }

  withFinalText(text: string): SegmentRecord[] | undefined {
    if (!this.segments.length) return undefined
    return [...this.segments, { index: this.segments.length, text, ...this.stamp() }]
  }
}
