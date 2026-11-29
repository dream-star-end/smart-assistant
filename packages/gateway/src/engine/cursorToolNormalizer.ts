import { synthesizeEmptyFailedToolPreview } from '@openclaude/protocol'
import {
  assistantTextOf,
  looseValue,
  nonnegative,
  recordOf,
  shellFieldText,
  textOf,
  type CursorEvent,
} from './cursorStreamParser.js'

const PROGRESS_DETAIL_MAX_CHARS = 120

const NATIVE_CURSOR_TOOL_NAMES: Record<string, string> = {
  shellToolCall: 'Bash',
  readToolCall: 'Read',
  writeToolCall: 'Write',
  createFileToolCall: 'Write',
  editToolCall: 'Edit',
  applyPatchToolCall: 'Edit',
  deleteFileToolCall: 'Edit',
  grepToolCall: 'Grep',
  searchToolCall: 'Grep',
  globToolCall: 'Glob',
  listDirToolCall: 'Glob',
  webFetchToolCall: 'WebFetch',
  webSearchToolCall: 'WebSearch',
  todoToolCall: 'TodoWrite',
  todoWriteToolCall: 'TodoWrite',
  updateTodosToolCall: 'TodoWrite',
  updatePlanToolCall: 'TodoWrite',
  taskToolCall: 'Task',
  askQuestionToolCall: 'AskUserQuestion',
  awaitToolCall: 'TaskOutput',
}

const TODO_TOOL_KINDS = new Set([
  'todoToolCall',
  'todoWriteToolCall',
  'updateTodosToolCall',
  'updatePlanToolCall',
])

export function toolCallOf(event: CursorEvent): Record<string, unknown> | null {
  return recordOf(event.tool_call ?? event.toolCall)
}

export function toolVariantOf(
  event: CursorEvent,
): { key: string; value: Record<string, unknown> } | null {
  const call = toolCallOf(event)
  if (!call) return null
  for (const [key, value] of Object.entries(call)) {
    const variant = recordOf(value)
    if (/ToolCall$/.test(key) && variant) return { key, value: variant }
  }
  return null
}

export function rawToolIdOf(event: CursorEvent): string {
  const call = toolCallOf(event)
  return textOf(
    event.call_id ??
      event.tool_call_id ??
      event.toolCallId ??
      event.id ??
      call?.call_id ??
      call?.tool_call_id ??
      call?.toolCallId,
  )
}

export function cursorToolKindOf(event: CursorEvent): string {
  const direct = event.tool_name ?? event.toolName ?? event.name
  if (typeof direct === 'string' && direct) return direct
  const variant = toolVariantOf(event)
  if (variant) return variant.key
  const call = toolCallOf(event)
  const nestedTool = recordOf(call?.tool)
  for (const candidate of [call?.name, call?.tool_name, call?.toolName, call?.type, nestedTool?.case]) {
    if (typeof candidate === 'string' && candidate) return candidate
  }
  return 'CursorTool'
}

function mcpToolNameOf(event: CursorEvent): string | null {
  const args = recordOf(toolVariantOf(event)?.value.args)
  const tool = [args?.toolName, args?.name].find(
    (candidate): candidate is string => typeof candidate === 'string' && !!candidate,
  )
  const server = [args?.serverIdentifier, args?.providerIdentifier].find(
    (candidate): candidate is string => typeof candidate === 'string' && !!candidate,
  )
  if (tool === 'ask_user') return 'AskUserQuestion'
  if (tool === 'present_options') return 'PresentOptions'
  if (server && tool) return `mcp__${server}__${tool}`
  return tool ?? null
}

export function toolNameOf(event: CursorEvent): string {
  const kind = cursorToolKindOf(event)
  if (kind === 'editToolCall') {
    const args = recordOf(toolVariantOf(event)?.value.args)
    const hasEditStrings =
      args?.old_string !== undefined ||
      args?.new_string !== undefined ||
      args?.oldString !== undefined ||
      args?.newString !== undefined
    if (args && args.streamContent !== undefined && !hasEditStrings) return 'Write'
  }
  if (NATIVE_CURSOR_TOOL_NAMES[kind]) return NATIVE_CURSOR_TOOL_NAMES[kind]!
  if (kind === 'mcpToolCall') {
    const mcpName = mcpToolNameOf(event)
    if (mcpName) return mcpName
  }
  if (kind.endsWith('ToolCall')) {
    const native = kind.slice(0, -'ToolCall'.length)
    if (native) return `${native[0]!.toUpperCase()}${native.slice(1)}`
  }
  return 'CursorTool'
}

export function todoStatusOf(value: unknown): string {
  const s = textOf(value)
  if (/COMPLETED|COMPLETING|DONE/i.test(s)) return 'completed'
  if (/IN_PROGRESS|INPROGRESS|ACTIVE/i.test(s)) return 'in_progress'
  return 'pending'
}

function toolInputForFileOps(
  kind: string,
  args: Record<string, unknown>,
  call: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  const filePath = textOf(args.path ?? args.file_path ?? call?.path)
  if (kind === 'readToolCall') {
    const offset = nonnegative(args.offset)
    const limit = nonnegative(args.limit)
    return {
      file_path: filePath,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    }
  }
  if (kind === 'editToolCall' || kind === 'applyPatchToolCall') {
    const oldString = args.old_string ?? args.oldString
    const newString = args.new_string ?? args.newString
    if (oldString !== undefined || newString !== undefined) {
      return {
        file_path: filePath,
        ...(oldString !== undefined ? { old_string: textOf(oldString) } : {}),
        ...(newString !== undefined ? { new_string: textOf(newString) } : {}),
      }
    }
    return { file_path: filePath, content: textOf(args.streamContent ?? args.content) }
  }
  if (kind === 'writeToolCall' || kind === 'createFileToolCall') {
    return { file_path: filePath, content: textOf(args.streamContent ?? args.content) }
  }
  if (kind === 'deleteFileToolCall') return { file_path: filePath }
  return undefined
}

function toolInputForSearchAndWeb(
  kind: string,
  args: Record<string, unknown>,
  call: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  if (kind === 'grepToolCall' || kind === 'searchToolCall') {
    return {
      pattern: textOf(args.pattern ?? args.query ?? args.regex),
      ...(args.path !== undefined ? { path: textOf(args.path) } : {}),
    }
  }
  if (kind === 'globToolCall') {
    return {
      pattern: textOf(args.globPattern ?? args.pattern ?? call?.globPattern),
      path: textOf(args.targetDirectory ?? args.path ?? call?.targetDirectory),
    }
  }
  if (kind === 'webSearchToolCall') {
    return { query: textOf(args.searchTerm ?? args.query ?? call?.searchTerm) }
  }
  if (kind === 'webFetchToolCall') {
    return {
      url: textOf(args.url ?? call?.url),
      ...(args.prompt !== undefined ? { prompt: textOf(args.prompt) } : {}),
    }
  }
  return undefined
}

function toolInputForTodo(args: Record<string, unknown>, fallback: unknown): unknown {
  const rawTodos = looseValue<Record<string, unknown>[]>(args.todos)
  if (!Array.isArray(rawTodos)) return fallback
  return {
    todos: rawTodos.map((todo) => ({
      content: textOf(todo?.content),
      status: todoStatusOf(todo?.status),
      ...(todo?.activeForm !== undefined ? { activeForm: textOf(todo.activeForm) } : {}),
    })),
  }
}

function mapAskQuestionItem(question: Record<string, unknown>, title: string): Record<string, unknown> {
  const rawOptions = Array.isArray(question?.options) ? question.options : []
  const options = rawOptions.map((option) => {
    const item = recordOf(option)
    return {
      label: textOf(item?.label ?? item?.text ?? item?.id),
      ...(item?.description !== undefined ? { description: textOf(item.description) } : {}),
    }
  })
  const multiSelect =
    question?.allowMultiple === true || textOf(question?.allowMultiple).toLowerCase() === 'true'
  return {
    question: textOf(question?.prompt ?? question?.question),
    ...(title ? { header: title.slice(0, 12) } : {}),
    ...(multiSelect ? { multiSelect: true } : {}),
    options,
  }
}

function toolInputForAskQuestion(args: Record<string, unknown>, fallback: unknown): unknown {
  const rawQuestions = looseValue<Record<string, unknown>[]>(args.questions)
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return fallback
  const title = textOf(args.title)
  const questions = rawQuestions
    .map((question) => mapAskQuestionItem(question, title))
    .filter((question) => Boolean(question.question))
  return questions.length === 0 ? fallback : { questions }
}

function toolInputForTaskOrMisc(
  kind: string,
  args: Record<string, unknown>,
  fallback: unknown,
): unknown {
  if (TODO_TOOL_KINDS.has(kind)) return toolInputForTodo(args, fallback)
  if (kind === 'askQuestionToolCall') return toolInputForAskQuestion(args, fallback)
  if (kind === 'taskToolCall') {
    const subagentType = textOf(args.subagentType)
    return {
      ...(args.description !== undefined ? { description: textOf(args.description) } : {}),
      ...(args.prompt !== undefined ? { prompt: textOf(args.prompt) } : {}),
      ...(subagentType ? { subagentType } : {}),
    }
  }
  if (kind === 'awaitToolCall') {
    const blockUntilMs = nonnegative(args.blockUntilMs)
    return {
      task_id: textOf(args.taskId),
      ...(blockUntilMs !== undefined ? { block_until_ms: blockUntilMs } : {}),
    }
  }
  if (kind === 'mcpToolCall') return recordOf(args.args) ?? {}
  return fallback
}

export function toolInputOf(event: CursorEvent): unknown {
  const call = toolCallOf(event)
  const variant = toolVariantOf(event)
  const source = variant?.value ?? call ?? {}
  const args = recordOf(source.args) ?? source
  const kind = cursorToolKindOf(event)
  if (kind === 'shellToolCall') {
    return { command: textOf(args.command ?? call?.command ?? event.input) }
  }
  const fileOp = toolInputForFileOps(kind, args, call)
  if (fileOp) return fileOp
  const searchOrWeb = toolInputForSearchAndWeb(kind, args, call)
  if (searchOrWeb) return searchOrWeb
  const fallback = event.input ?? event.rawInput ?? event.arguments ?? variant?.value ?? call ?? {}
  return toolInputForTaskOrMisc(kind, args, fallback)
}

export function toolResultValueOf(event: CursorEvent): unknown {
  const call = toolCallOf(event)
  const variant = toolVariantOf(event)
  return (
    event.output ??
    event.rawOutput ??
    variant?.value.result ??
    call?.result ??
    event.result ??
    event.content ??
    call ??
    ''
  )
}

export function failureValueOf(value: unknown): unknown {
  const result = recordOf(value)
  if (!result) return undefined
  return result.error ?? result.failure ?? result.rejected
}

export function questionSkippedByRuntime(event: CursorEvent): boolean {
  if (cursorToolKindOf(event) !== 'askQuestionToolCall') return false
  const serialized = JSON.stringify([toolResultValueOf(event), event.output, event.rawOutput])
  return serialized.includes('Questions skipped by the user')
}

export function shellIoOf(event: CursorEvent): { stdout: string; stderr: string; exitCode?: number } {
  const call = toolCallOf(event)
  const variant = toolVariantOf(event)
  const rawResult = toolResultValueOf(event)
  const result = recordOf(rawResult)
  const success = recordOf(result?.success) ?? result
  const source = success ?? variant?.value ?? call ?? {}
  const stdout = shellFieldText(source.stdout ?? variant?.value.stdout ?? call?.stdout)
  const stderr = shellFieldText(source.stderr ?? variant?.value.stderr ?? call?.stderr)
  const exitRaw = source.exitCode ?? source.exit_code
  const exitCode = typeof exitRaw === 'number' && Number.isFinite(exitRaw) ? exitRaw : undefined
  return { stdout, stderr, ...(exitCode !== undefined ? { exitCode } : {}) }
}

export function toolFailed(event: CursorEvent): boolean {
  if (questionSkippedByRuntime(event)) return false
  const call = toolCallOf(event)
  const variant = toolVariantOf(event)
  const resultValue = toolResultValueOf(event)
  const result = recordOf(resultValue)
  const statuses = [
    event.status,
    event.subtype,
    call?.status,
    variant?.value.status,
    result?.case,
    result?.status,
  ].map((value) => textOf(value).toLowerCase())
  const hasFailure =
    event.is_error === true ||
    failureValueOf(resultValue) !== undefined ||
    failureValueOf(variant?.value.result) !== undefined ||
    failureValueOf(call?.result) !== undefined ||
    statuses.some((status) => ['error', 'failed', 'failure', 'rejected'].includes(status))
  if (hasFailure) return true
  if (cursorToolKindOf(event) === 'shellToolCall') {
    const exitCode = shellIoOf(event).exitCode
    if (typeof exitCode === 'number' && exitCode !== 0) return true
  }
  return false
}

function toolOutputForShellOrFile(
  kind: string,
  event: CursorEvent,
  source: Record<string, unknown>,
  variant: { key: string; value: Record<string, unknown> } | null,
  call: Record<string, unknown> | null,
  rawResult: unknown,
): { output: string; outputJson: unknown } | null {
  if (kind === 'shellToolCall') {
    const { stdout, stderr, exitCode } = shellIoOf(event)
    const output = [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n' : '')
    return {
      output,
      outputJson: {
        ...(stdout ? { stdout } : {}),
        ...(stderr ? { stderr } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    }
  }
  if (kind === 'readToolCall') {
    const content = source.content ?? variant?.value.content ?? call?.content ?? rawResult
    return { output: textOf(content), outputJson: structuredClone(content) }
  }
  if (kind === 'globToolCall') {
    const files = source.files ?? variant?.value.files ?? call?.files ?? rawResult
    return {
      output: Array.isArray(files) ? files.map(textOf).join('\n') : textOf(files),
      outputJson: structuredClone(files),
    }
  }
  return null
}

function toolOutputForAwait(
  event: CursorEvent,
  rawResult: unknown,
): { output: string; outputJson: unknown } {
  const output = textOf(rawResult)
  const trimmed = output.trim()
  const blank = !trimmed || trimmed === '{}' || trimmed === 'null'
  if (blank && toolFailed(event)) {
    const taskId = textOf(recordOf(toolInputOf(event))?.task_id)
    const status = textOf(event.status || event.subtype || 'failed') || 'failed'
    const synthesized = synthesizeEmptyFailedToolPreview({
      toolName: 'TaskOutput',
      engine: 'cursor',
      taskId,
      status,
    })
    return { output: synthesized, outputJson: { error: synthesized } }
  }
  return { output, outputJson: structuredClone(rawResult) }
}

function toolOutputForWebOrMcp(
  kind: string,
  source: Record<string, unknown>,
  rawResult: unknown,
): { output: string; outputJson: unknown } | null {
  if ((kind === 'webSearchToolCall' || kind === 'webFetchToolCall') && Array.isArray(source.references)) {
    const output = source.references
      .map((reference) => {
        const item = recordOf(reference)
        return textOf(item?.chunk ?? item?.content ?? item?.url ?? reference)
      })
      .filter(Boolean)
      .join('\n')
    return { output: output || textOf(rawResult), outputJson: structuredClone(source.references) }
  }
  if (kind === 'mcpToolCall' && Array.isArray(source.content)) {
    const content = source.content.map((block) => {
      const item = recordOf(block)
      const nestedText = recordOf(item?.text)
      return textOf(nestedText?.text ?? item?.text ?? block)
    })
    return { output: content.join('\n'), outputJson: structuredClone(source.content) }
  }
  return null
}

export function toolOutputOf(event: CursorEvent): { output: string; outputJson: unknown } {
  const call = toolCallOf(event)
  const variant = toolVariantOf(event)
  const rawResult = toolResultValueOf(event)
  const failed =
    failureValueOf(rawResult) ??
    failureValueOf(variant?.value.result) ??
    failureValueOf(call?.result) ??
    failureValueOf(event.result)
  if (failed !== undefined) return { output: textOf(failed), outputJson: structuredClone(failed) }

  const result = recordOf(rawResult)
  const source = recordOf(result?.success) ?? result ?? variant?.value ?? call ?? {}
  const kind = cursorToolKindOf(event)
  const shellOrFile = toolOutputForShellOrFile(kind, event, source, variant, call, rawResult)
  if (shellOrFile) return shellOrFile
  const webOrMcp = toolOutputForWebOrMcp(kind, source, rawResult)
  if (webOrMcp) return webOrMcp
  if (kind === 'awaitToolCall') return toolOutputForAwait(event, rawResult)
  return { output: textOf(rawResult), outputJson: structuredClone(rawResult) }
}

export function clampProgressDetail(text: string, max = PROGRESS_DETAIL_MAX_CHARS): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  if (!oneLine) return ''
  if (oneLine.length <= max) return oneLine
  return `${oneLine.slice(0, Math.max(0, max - 1))}…`
}

export function fallbackPendingToolProgress(oldestToolName: string): string {
  const name = oldestToolName.trim()
  if (!name || name === 'unknown') return '子任务运行中'
  return `子任务 ${name} 运行中`
}

export function isBlockingOcMemoryDelegateCommand(command: string): boolean {
  return /\boc-memory\s+(delegate-wait|delegate|request-review)\b/i.test(command)
}

export function isBlockingOcMemoryDelegateTool(
  tool: { toolName?: string; inputJson?: unknown; inputPreview?: string } | undefined,
): boolean {
  if (!tool) return false
  const name = (tool.toolName || '').toLowerCase()
  if (name && name !== 'bash' && name !== 'shell') return false
  const input = recordOf(tool.inputJson)
  const command = typeof input?.command === 'string' ? input.command : String(tool.inputPreview || '')
  return isBlockingOcMemoryDelegateCommand(command)
}

export function parseLastJsonlObjects(tail: string, maxRecords = 12): Record<string, unknown>[] {
  if (!tail) return []
  const lines = tail.split('\n')
  const out: Record<string, unknown>[] = []
  for (let i = lines.length - 1; i >= 0 && out.length < maxRecords; i -= 1) {
    const line = lines[i]!.trim()
    if (!line) continue
    try {
      const rec = recordOf(JSON.parse(line) as unknown)
      if (rec) out.push(rec)
    } catch (err) {
      void err
    }
  }
  return out.reverse()
}

export function toolProgressFromArgs(
  toolName: string,
  args: Record<string, unknown> | null,
): string {
  const name = toolName.trim() || 'Tool'
  if (!args) return name
  if (/^execute[-_]?extra[-_]?tool$/i.test(name)) {
    const inner = textOf(args.tool_name ?? args.toolName)
    const params = recordOf(args.params ?? args.arguments ?? args.input)
    if (inner) return toolProgressFromArgs(inner, params)
  }
  const filePath = textOf(args.path ?? args.file_path ?? args.filePath ?? args.targetDirectory)
  if (filePath) return `${name} ${filePath}`
  const pattern = textOf(args.pattern ?? args.query ?? args.searchTerm ?? args.globPattern)
  if (pattern) return `${name} ${pattern}`
  const command = textOf(args.command)
  if (command) return `${name} ${command}`
  const desc = textOf(args.description ?? args.prompt)
  if (desc) return `${name} ${desc}`
  return name
}

function progressFromContentArray(content: unknown[]): string | null {
  for (let i = content.length - 1; i >= 0; i -= 1) {
    const block = recordOf(content[i])
    if (!block) continue
    const blockType = textOf(block.type ?? block.kind).toLowerCase()
    if (blockType === 'tool_use') {
      const name = textOf(block.name) || 'Tool'
      return clampProgressDetail(toolProgressFromArgs(name, recordOf(block.input)))
    }
    if (blockType === 'text' || blockType === 'thinking') {
      const text = textOf(block.text).trim()
      if (text) return clampProgressDetail(text)
    }
  }
  return null
}

export function progressFromTranscriptRecord(record: Record<string, unknown>): string | null {
  const type = textOf(record.type).toLowerCase()
  if (type === 'tool_call') {
    const name = toolNameOf(record as CursorEvent)
    const args = recordOf(toolInputOf(record as CursorEvent))
    return clampProgressDetail(toolProgressFromArgs(name, args))
  }
  const message = recordOf(record.message)
  const content = message?.content ?? record.content
  if (Array.isArray(content)) {
    const detail = progressFromContentArray(content)
    if (detail) return detail
  }
  if (type === 'assistant' || textOf(record.role) === 'assistant') {
    const text = assistantTextOf(record as CursorEvent).trim()
    if (text) return clampProgressDetail(text)
  }
  return null
}

export function progressDetailFromJsonlTail(tail: string): string | null {
  const records = parseLastJsonlObjects(tail)
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const detail = progressFromTranscriptRecord(records[i]!)
    if (detail) return detail
  }
  return null
}
