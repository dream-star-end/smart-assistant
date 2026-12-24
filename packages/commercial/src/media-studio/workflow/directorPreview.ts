import { isWorkflowNodeKind, WORKFLOW_NODE_SPECS, type WorkflowNodeKind } from './types.js'

type PreviewNode = {
  id: string
  refId?: string
  label: string
  kind: WorkflowNodeKind
  position: { x: number; y: number }
  detail: string
}

export type PatchPreview =
  | { stage: 'begin' | 'end' }
  | { stage: 'node'; node: PreviewNode }
  | { stage: 'edge'; edge: { sourceRef: string; targetRef: string } }

export function patchBaseY(nodes: readonly { position: { y: number } }[]): number {
  return nodes.length ? Math.max(0, ...nodes.map(n => n.position.y)) + 620 : 60
}

export function patchPosition(position: unknown, index: number, baseY: number) {
  if (position && typeof position === 'object') {
    const { x, y } = position as Record<string, unknown>
    if (Number.isFinite(Number(x)) && Number.isFinite(Number(y))) return { x: Number(x), y: Number(y) }
  }
  return { x: 60 + (index % 3) * 360, y: baseY + Math.floor(index / 3) * 620 }
}

type Context = 'root' | 'args' | 'nodes' | 'edges' | 'item' | 'other'
type Frame = { context: Context; start: number; key?: string; expectKey: boolean; close: string }

function childContext(parent: Frame | undefined, char: string): Context {
  if (!parent) return char === '{' ? 'root' : 'other'
  if (parent.context === 'root' && parent.key === 'args' && char === '{') return 'args'
  if (parent.context === 'args' && char === '[') {
    if (parent.key === 'nodes' || parent.key === 'upsertNodes') return 'nodes'
    if (parent.key === 'edges' || parent.key === 'upsertEdges') return 'edges'
  }
  if ((parent.context === 'nodes' || parent.context === 'edges') && char === '{') return 'item'
  return 'other'
}

function shortText(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 100) : ''
}

/**
 * A read-only tap on the tool buffer. Scan each UTF-16 unit once, not the whole growing JSON
 * on each token. Only a closed object directly in args.nodes / edges can produce a draft.
 * No config, partial JSON, blob, or editable node leaves this tap. The ordinary parser and
 * transactional DAG validation remain the only path to edits and execution.
 */
export class DirectorPatchPreview {
  private cursor = 0
  private stack: Frame[] = []
  private stringStart = -1
  private escaped = false
  private enabled = false
  private finished = false
  private pending: PatchPreview[] = []
  private nodeIndex = 0

  constructor(private readonly baseY: number, private readonly emit: (event: PatchPreview) => void) {}

  scan(buffer: string, end: number) {
    if (this.finished) return
    for (; this.cursor < end; this.cursor++) {
      const c = buffer[this.cursor]!
      const frame = this.stack.at(-1)
      if (this.stringStart !== -1) {
        if (this.escaped) this.escaped = false
        else if (c === '\\') this.escaped = true
        else if (c === '"') {
          if (frame?.context === 'root' || frame?.context === 'args') {
            const token = buffer.slice(this.stringStart + 1, this.cursor)
            if (frame.expectKey) {
              frame.key = token
              frame.expectKey = false
            } else if (frame.context === 'root' && frame.key === 'tool') {
              if (token !== 'apply_workflow_patch') {
                this.finished = true
                return
              }
              this.enabled = true
              this.emit({ stage: 'begin' })
              for (const item of this.pending) this.emit(item)
              this.pending = []
            }
          }
          this.stringStart = -1
        }
      } else if (c === '"') this.stringStart = this.cursor
      else if (c === '{' || c === '[') {
        this.stack.push({ context: childContext(frame, c), start: this.cursor,
          expectKey: c === '{', close: c === '{' ? '}' : ']' })
      } else if (c === ',' && frame?.close === '}') {
        frame.key = undefined
        frame.expectKey = true
      } else if (c === '}' || c === ']') {
        if (!frame || frame.close !== c) {
          this.finished = true
          return
        }
        this.stack.pop()
        if (frame.context === 'item') {
          const raw = buffer.slice(frame.start, this.cursor + 1)
          let item: Record<string, unknown>
          try { item = JSON.parse(raw) } catch { continue }
          const delta = this.project(item, this.stack.at(-1)?.context === 'nodes')
          if (delta && this.enabled) this.emit(delta)
          else if (delta) this.pending.push(delta)
        }
        if (!this.stack.length) {
          this.finished = true
          return
        }
      }
    }
  }

  private project(item: Record<string, unknown>, node: boolean): PatchPreview | undefined {
    if (!node) {
      const sourceRef = shortText(item.sourceRef || item.sourceNodeId)
      const targetRef = shortText(item.targetRef || item.targetNodeId)
      if (sourceRef && targetRef) return { stage: 'edge', edge: { sourceRef, targetRef } }
      return
    }
    const index = this.nodeIndex++
    if (item.id || !isWorkflowNodeKind(item.kind)) return
    const cfg = item.config as Record<string, unknown> | null
    const detail = [shortText(cfg?.model), shortText(cfg?.aspect),
      typeof cfg?.durationSec === 'number' ? String(cfg.durationSec) + ' 秒' : ''].filter(Boolean).join(' · ')
    return { stage: 'node', node: {
      id: 'draft-' + index, refId: shortText(item.refId), kind: item.kind,
      label: shortText(item.label) || WORKFLOW_NODE_SPECS[item.kind].label,
      position: patchPosition(item.position, index, this.baseY), detail,
    } }
  }
}
