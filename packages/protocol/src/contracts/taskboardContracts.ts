/**
 * Modular TypeBox REST contracts for `taskboard` (`/api/board/*`) domain (OCV5-1185 P1-4B).
 *
 * L0 Contract Invariant: ZERO `node:*` imports; open object schemas for wire forward/backward
 * compatibility across personal and commercial container proxies.
 */
import { type Static, Type } from '@sinclair/typebox'

export const TaskboardTicketTypeContractSchema = Type.Union([
  Type.Literal('bug'),
  Type.Literal('feature'),
  Type.Literal('spike'),
  Type.Literal('chore'),
])
export type TaskboardTicketTypeContract = Static<typeof TaskboardTicketTypeContractSchema>

export const TaskboardTicketStatusContractSchema = Type.Union([
  Type.Literal('backlog'),
  Type.Literal('ready'),
  Type.Literal('running'),
  Type.Literal('waiting_human'),
  Type.Literal('blocked'),
  Type.Literal('done'),
  Type.Literal('canceled'),
])
export type TaskboardTicketStatusContract = Static<typeof TaskboardTicketStatusContractSchema>

export const TaskboardTicketPriorityContractSchema = Type.Union([
  Type.Literal('P0'),
  Type.Literal('P1'),
  Type.Literal('P2'),
  Type.Literal('P3'),
])
export type TaskboardTicketPriorityContract = Static<typeof TaskboardTicketPriorityContractSchema>

export const TaskboardProjectItemSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  key: Type.String({ minLength: 1 }),
  name: Type.String(),
  description: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  workspace: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  archivedAt: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
})
export type TaskboardProjectItemContract = Static<typeof TaskboardProjectItemSchema>

export const TaskboardListProjectsQuerySchema = Type.Object({
  includeArchived: Type.Optional(Type.String()),
})
export type TaskboardListProjectsQueryContract = Static<typeof TaskboardListProjectsQuerySchema>

export const TaskboardListProjectsResponseSchema = Type.Object({
  items: Type.Array(TaskboardProjectItemSchema),
})
export type TaskboardListProjectsResponseContract = Static<
  typeof TaskboardListProjectsResponseSchema
>

export const TaskboardCreateProjectRequestSchema = Type.Object({
  key: Type.String({ minLength: 1 }),
  name: Type.String({ minLength: 1 }),
  description: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  workspace: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  labels: Type.Optional(Type.Array(Type.String())),
  templateIds: Type.Optional(Type.Array(Type.String())),
  executionAgentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type TaskboardCreateProjectRequestContract = Static<
  typeof TaskboardCreateProjectRequestSchema
>

export const TaskboardProjectEnvelopeResponseSchema = Type.Object({
  ok: Type.Optional(Type.Boolean()),
  project: TaskboardProjectItemSchema,
})
export type TaskboardProjectEnvelopeResponseContract = Static<
  typeof TaskboardProjectEnvelopeResponseSchema
>

export const TaskboardPatchProjectRequestSchema = Type.Object({
  name: Type.Optional(Type.String()),
  description: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  workspace: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  labels: Type.Optional(Type.Array(Type.String())),
  archivedAt: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
})
export type TaskboardPatchProjectRequestContract = Static<typeof TaskboardPatchProjectRequestSchema>

export const TaskboardBoardViewQuerySchema = Type.Object({
  ticketType: Type.Optional(Type.String()),
})
export type TaskboardBoardViewQueryContract = Static<typeof TaskboardBoardViewQuerySchema>

export const TaskboardBoardViewResponseSchema = Type.Object({
  project: TaskboardProjectItemSchema,
  pipeline: Type.Record(Type.String(), Type.Unknown()),
  ticketType: Type.String(),
  columns: Type.Array(Type.Record(Type.String(), Type.Unknown())),
  inbox: Type.Array(Type.Record(Type.String(), Type.Unknown())),
  backlog: Type.Object({
    tickets: Type.Array(Type.Record(Type.String(), Type.Unknown())),
  }),
})
export type TaskboardBoardViewResponseContract = Static<typeof TaskboardBoardViewResponseSchema>

export const TaskboardProjectContextResponseSchema = Type.Object({
  version: Type.Optional(Type.Number()),
  instructions: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  context: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
})
export type TaskboardProjectContextResponseContract = Static<
  typeof TaskboardProjectContextResponseSchema
>

export const TaskboardPutProjectContextRequestSchema = Type.Object({
  expectedVersion: Type.Number(),
  instructions: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  skillNames: Type.Optional(Type.Array(Type.String())),
})
export type TaskboardPutProjectContextRequestContract = Static<
  typeof TaskboardPutProjectContextRequestSchema
>

export const TaskboardTicketItemSchema = Type.Object({
  id: Type.Optional(Type.String()),
  identifier: Type.String({ minLength: 1 }),
  projectId: Type.Optional(Type.String()),
  type: Type.String(),
  status: Type.String(),
  priority: Type.Optional(Type.String()),
  title: Type.String(),
  version: Type.Integer({ minimum: 0 }),
})
export type TaskboardTicketItemContract = Static<typeof TaskboardTicketItemSchema>

export const TaskboardListTicketsQuerySchema = Type.Object({
  projectId: Type.Optional(Type.String()),
  status: Type.Optional(Type.String()),
  type: Type.Optional(Type.String()),
  priority: Type.Optional(Type.String()),
  assignee: Type.Optional(Type.String()),
  q: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type TaskboardListTicketsQueryContract = Static<typeof TaskboardListTicketsQuerySchema>

export const TaskboardListTicketsResponseSchema = Type.Object({
  items: Type.Array(TaskboardTicketItemSchema),
  total: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type TaskboardListTicketsResponseContract = Static<typeof TaskboardListTicketsResponseSchema>

export const TaskboardCreateTicketRequestSchema = Type.Object({
  projectId: Type.String({ minLength: 1 }),
  type: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1 }),
  body: Type.Optional(Type.String()),
  priority: Type.Optional(Type.String()),
  severity: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  labels: Type.Optional(Type.Array(Type.String())),
  assignee: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type TaskboardCreateTicketRequestContract = Static<typeof TaskboardCreateTicketRequestSchema>

export const TaskboardTicketEnvelopeResponseSchema = Type.Object({
  ok: Type.Optional(Type.Boolean()),
  ticket: TaskboardTicketItemSchema,
})
export type TaskboardTicketEnvelopeResponseContract = Static<
  typeof TaskboardTicketEnvelopeResponseSchema
>

export const TaskboardPatchTicketRequestSchema = Type.Object({
  expectedVersion: Type.Integer({ minimum: 0 }),
  title: Type.Optional(Type.String()),
  body: Type.Optional(Type.String()),
  priority: Type.Optional(Type.String()),
  severity: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  labels: Type.Optional(Type.Array(Type.String())),
  assignee: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  blockedReason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type TaskboardPatchTicketRequestContract = Static<typeof TaskboardPatchTicketRequestSchema>

export const TaskboardTicketCommentsResponseSchema = Type.Object({
  items: Type.Array(Type.Record(Type.String(), Type.Unknown())),
})
export type TaskboardTicketCommentsResponseContract = Static<
  typeof TaskboardTicketCommentsResponseSchema
>

export const TaskboardCreateCommentRequestSchema = Type.Object({
  body: Type.String({ minLength: 1 }),
  runId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  author: Type.Optional(Type.String()),
})
export type TaskboardCreateCommentRequestContract = Static<
  typeof TaskboardCreateCommentRequestSchema
>

export const TaskboardCreateCommentResponseSchema = Type.Object({
  ok: Type.Boolean(),
  comment: Type.Record(Type.String(), Type.Unknown()),
})
export type TaskboardCreateCommentResponseContract = Static<
  typeof TaskboardCreateCommentResponseSchema
>

export const TaskboardApproveTicketRequestSchema = Type.Object({
  expectedVersion: Type.Integer({ minimum: 0 }),
  owner: Type.Optional(Type.String()),
  close: Type.Optional(Type.Boolean()),
})
export type TaskboardApproveTicketRequestContract = Static<
  typeof TaskboardApproveTicketRequestSchema
>

export const TaskboardMoveTicketRequestSchema = Type.Object({
  expectedVersion: Type.Integer({ minimum: 0 }),
  toStageId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  reason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  confirmSkippedStages: Type.Optional(Type.Boolean()),
  cancelRunningRun: Type.Optional(Type.Boolean()),
})
export type TaskboardMoveTicketRequestContract = Static<typeof TaskboardMoveTicketRequestSchema>

export const TaskboardMoveTicketResponseSchema = Type.Object({
  ticket: TaskboardTicketItemSchema,
  move: Type.Record(Type.String(), Type.Unknown()),
})
export type TaskboardMoveTicketResponseContract = Static<typeof TaskboardMoveTicketResponseSchema>

export const TaskboardTimelineResponseSchema = Type.Object({
  items: Type.Array(Type.Record(Type.String(), Type.Unknown())),
})
export type TaskboardTimelineResponseContract = Static<typeof TaskboardTimelineResponseSchema>

export const TaskboardSettingsResponseSchema = Type.Object({
  settings: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  usage: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
})
export type TaskboardSettingsResponseContract = Static<typeof TaskboardSettingsResponseSchema>
