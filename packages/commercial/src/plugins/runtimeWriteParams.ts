// Provider-specific write param preparation, media sealing, and target snapshot verification for PluginRuntimeFacade.

import {
  type KnowledgePlanetSealedMedia,
  sealKnowledgePlanetMedia,
} from './knowledgePlanetMedia.js'
import { PluginRuntimeFacadeError, type RuntimeFacadeDeps } from './runtimeTypes.js'

interface WriteParamInput {
  userId: number
  targetId: string
  actionId: string
  params: Record<string, unknown>
}

interface KnowledgePlanetCommentPage {
  count: number
  sort: 'asc' | 'desc'
  beginTime?: string
  endTime?: string
}

function normalizeKnowledgePlanetCommentPage(value: unknown): KnowledgePlanetCommentPage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin comment lookup page is invalid')
  }
  const raw = value as Record<string, unknown>
  const allowed = new Set(['count', 'sort', 'beginTime', 'endTime'])
  if (Object.keys(raw).some((key) => !allowed.has(key))) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin comment lookup page is invalid')
  }
  if (
    !Number.isInteger(raw.count) ||
    (raw.count as number) < 1 ||
    (raw.count as number) > 50 ||
    !['asc', 'desc'].includes(String(raw.sort)) ||
    (raw.beginTime !== undefined &&
      (typeof raw.beginTime !== 'string' || raw.beginTime.length > 80)) ||
    (raw.endTime !== undefined && (typeof raw.endTime !== 'string' || raw.endTime.length > 80))
  ) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin comment lookup page is invalid')
  }
  return {
    count: raw.count as number,
    sort: raw.sort as 'asc' | 'desc',
    ...(typeof raw.beginTime === 'string' ? { beginTime: raw.beginTime } : {}),
    ...(typeof raw.endTime === 'string' ? { endTime: raw.endTime } : {}),
  }
}

function knowledgePlanetRemovalIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin media removal ids are invalid')
  }
  return [...new Set(value)] as string[]
}

function zhihuExactTargetSnapshot(
  entity: Record<string, unknown> | undefined,
  expectedId: string,
  selfToken: string,
): { expectedDigest: string; owned: true } | null {
  const expectedDigest = entity?.contentDigest
  const authorUrlToken = entity?.authorUrlToken
  const revision = entity?.revision
  const updatedAt = entity?.updatedAt
  const hasRevision = typeof revision === 'string' && revision.length > 0
  const hasUpdatedAt = typeof updatedAt === 'string' && updatedAt.length > 0
  if (
    !entity ||
    entity.id !== expectedId ||
    authorUrlToken !== selfToken ||
    typeof expectedDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(expectedDigest) ||
    (!hasRevision && !hasUpdatedAt)
  ) {
    return null
  }
  return { expectedDigest, owned: true }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function extractMediaIds(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return list.flatMap((item) => {
    const id = (item as Record<string, unknown>)?.id
    return typeof id === 'string' ? [id] : []
  })
}

async function sealProviderImages(
  deps: RuntimeFacadeDeps,
  userId: number,
  imagePaths: string[],
): Promise<KnowledgePlanetSealedMedia[]> {
  if (imagePaths.length === 0) return []
  if (!deps.knowledgePlanetMedia) {
    throw new PluginRuntimeFacadeError('RUNTIME_UNAVAILABLE', 'Plugin media is unavailable')
  }
  return sealKnowledgePlanetMedia({
    userId,
    items: imagePaths.map((path) => ({ path, kind: 'image' as const })),
    deps: deps.knowledgePlanetMedia,
  })
}

function applyKnowledgePlanetEditSnapshot(
  input: WriteParamInput,
  prepared: Record<string, unknown>,
  topic: Record<string, unknown>,
  digest: string,
): void {
  if (topic.type !== 'talk') {
    throw new PluginRuntimeFacadeError(
      'BAD_REQUEST',
      'Plugin can edit ordinary Knowledge Planet topics only',
    )
  }
  const imageIds = extractMediaIds(topic.images)
  const fileIds = extractMediaIds(topic.files)
  const preserve = input.params.preserveExistingMedia !== false
  const hasRemoveImageIds = Object.hasOwn(input.params, 'removeImageIds')
  const hasRemoveFileIds = Object.hasOwn(input.params, 'removeFileIds')
  if (!preserve && (hasRemoveImageIds || hasRemoveFileIds)) {
    throw new PluginRuntimeFacadeError(
      'BAD_REQUEST',
      'Plugin media removal cannot be combined with clearing all existing media',
    )
  }
  const removeImageIds = hasRemoveImageIds
    ? knowledgePlanetRemovalIds(input.params.removeImageIds)
    : []
  const removeFileIds = hasRemoveFileIds
    ? knowledgePlanetRemovalIds(input.params.removeFileIds)
    : []
  if (
    removeImageIds.some((id) => !imageIds.includes(id)) ||
    removeFileIds.some((id) => !fileIds.includes(id))
  ) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin media removal target is stale')
  }
  const removeImages = new Set(removeImageIds)
  const removeFiles = new Set(removeFileIds)
  const keepImageIds = preserve ? imageIds.filter((id) => !removeImages.has(id)) : []
  const keepFileIds = preserve ? fileIds.filter((id) => !removeFiles.has(id)) : []
  const previousText = typeof topic.text === 'string' ? topic.text : ''
  // edit_topic is a full-replacement upstream API. Omitting `text` means
  // "media-only edit", not "clear the body"; an explicitly supplied
  // empty string still keeps its existing clear-text semantics.
  if (!Object.hasOwn(input.params, 'text')) prepared.text = previousText
  const manifest = prepared.mediaManifest as KnowledgePlanetSealedMedia[]
  const newImages = manifest.filter((item) => item.kind === 'image').length
  const newFiles = manifest.filter((item) => item.kind === 'file').length
  if (keepImageIds.length + newImages > 9 || keepFileIds.length + newFiles > 9) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin topic media limit exceeded')
  }
  prepared.preserveExistingMedia = preserve
  if (hasRemoveImageIds) prepared.removeImageIds = removeImageIds
  if (hasRemoveFileIds) prepared.removeFileIds = removeFileIds
  prepared.editSnapshot = { expectedDigest: digest, previousText, keepImageIds, keepFileIds }
  if (
    String(prepared.text ?? '').length === 0 &&
    keepImageIds.length + keepFileIds.length + newImages + newFiles === 0
  ) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin topic cannot be empty')
  }
}

async function prepareKnowledgePlanetDeleteComment(
  deps: RuntimeFacadeDeps,
  input: WriteParamInput,
  prepared: Record<string, unknown>,
): Promise<void> {
  const topicId = String(input.params.topicId ?? '')
  const commentId = String(input.params.commentId ?? '')
  const lookupPage = Object.hasOwn(input.params, 'lookupPage')
    ? normalizeKnowledgePlanetCommentPage(input.params.lookupPage)
    : null
  if (lookupPage) prepared.lookupPage = lookupPage
  let comment: Record<string, unknown> | undefined
  const pages: KnowledgePlanetCommentPage[] = lookupPage
    ? [lookupPage]
    : [
        { count: 50, sort: 'desc' },
        { count: 50, sort: 'asc' },
      ]
  for (const page of pages) {
    const read = (await deps.call({
      userId: input.userId,
      targetId: input.targetId,
      actionId: 'list_comments',
      params: { topicId, ...page },
    })) as { comments?: Record<string, unknown>[] }
    comment = read.comments?.find((candidate) => candidate.id === commentId)
    if (comment) break
  }
  const digest = comment?.contentDigest
  if (!comment || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin comment snapshot is unavailable')
  }
  prepared.deleteSnapshot = {
    expectedDigest: digest,
    preview: String(comment.text ?? '').slice(0, 1000),
  }
}

async function sealKnowledgePlanetMediaParams(
  deps: RuntimeFacadeDeps,
  input: WriteParamInput,
  prepared: Record<string, unknown>,
): Promise<void> {
  const imagePaths = stringList(input.params.images)
  const filePaths = stringList(input.params.files)
  if (imagePaths.length + filePaths.length > 0) {
    if (!deps.knowledgePlanetMedia) {
      throw new PluginRuntimeFacadeError('RUNTIME_UNAVAILABLE', 'Plugin media is unavailable')
    }
    prepared.mediaManifest = await sealKnowledgePlanetMedia({
      userId: input.userId,
      items: [
        ...imagePaths.map((path) => ({ path, kind: 'image' as const })),
        ...filePaths.map((path) => ({ path, kind: 'file' as const })),
      ],
      deps: deps.knowledgePlanetMedia,
    })
  } else if (['create_topic', 'create_comment', 'edit_topic'].includes(input.actionId)) {
    prepared.mediaManifest = []
  }
  if (['create_topic', 'create_comment', 'edit_topic'].includes(input.actionId)) {
    prepared.text = typeof input.params.text === 'string' ? input.params.text : ''
  }
}

async function prepareKnowledgePlanetTopicSnapshot(
  deps: RuntimeFacadeDeps,
  input: WriteParamInput,
  prepared: Record<string, unknown>,
): Promise<void> {
  const read = (await deps.call({
    userId: input.userId,
    targetId: input.targetId,
    actionId: 'get_topic',
    params: { topicId: String(input.params.topicId ?? '') },
  })) as { topic?: Record<string, unknown> }
  const topic = read?.topic
  const digest = topic?.contentDigest
  if (!topic || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin topic snapshot is unavailable')
  }
  if (input.actionId === 'edit_topic') {
    applyKnowledgePlanetEditSnapshot(input, prepared, topic, digest)
  } else {
    prepared.deleteSnapshot = {
      expectedDigest: digest,
      preview: String(topic.text ?? topic.title ?? '').slice(0, 1000),
    }
  }
}

function validateKnowledgePlanetCreatePayload(
  actionId: string,
  prepared: Record<string, unknown>,
): void {
  if (actionId === 'create_topic') {
    const manifest = prepared.mediaManifest as KnowledgePlanetSealedMedia[]
    if (String(prepared.text ?? '').length === 0 && manifest.length === 0) {
      throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin topic cannot be empty')
    }
  }
  if (actionId === 'create_comment') {
    const manifest = prepared.mediaManifest as KnowledgePlanetSealedMedia[]
    if (
      manifest.some((item) => item.kind !== 'image') ||
      (String(prepared.text ?? '').length === 0 && manifest.length === 0)
    ) {
      throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin comment cannot be empty')
    }
  }
}

export async function prepareKnowledgePlanetWriteParams(
  deps: RuntimeFacadeDeps,
  input: WriteParamInput,
): Promise<Record<string, unknown>> {
  if (
    Object.hasOwn(input.params, 'mediaManifest') ||
    Object.hasOwn(input.params, 'editSnapshot') ||
    Object.hasOwn(input.params, 'deleteSnapshot') ||
    Object.hasOwn(input.params, 'automationSourceSnapshot')
  ) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'server-owned Plugin fields are forbidden')
  }
  const prepared: Record<string, unknown> = { ...input.params }
  await sealKnowledgePlanetMediaParams(deps, input, prepared)
  if (input.actionId === 'edit_topic' || input.actionId === 'delete_topic') {
    await prepareKnowledgePlanetTopicSnapshot(deps, input, prepared)
  }
  if (input.actionId === 'delete_comment') {
    await prepareKnowledgePlanetDeleteComment(deps, input, prepared)
  }
  validateKnowledgePlanetCreatePayload(input.actionId, prepared)
  return prepared
}

async function fetchWeiboOwnedPostDigest(
  deps: RuntimeFacadeDeps,
  input: WriteParamInput,
  errorMessage: string,
): Promise<string> {
  const expectedUserId = String(input.params.userId ?? '')
  const expectedPostId = String(input.params.postId ?? '')
  const read = (await deps.call({
    userId: input.userId,
    targetId: input.targetId,
    actionId: 'get_post',
    params: { userId: expectedUserId, postId: expectedPostId },
  })) as { post?: Record<string, unknown> }
  const post = read.post
  const expectedDigest = post?.contentDigest
  if (
    !post ||
    post.userId !== expectedUserId ||
    post.id !== expectedPostId ||
    post.owned !== true ||
    typeof expectedDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(expectedDigest)
  ) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', errorMessage)
  }
  return expectedDigest
}

async function prepareWeiboDeleteComment(
  deps: RuntimeFacadeDeps,
  input: WriteParamInput,
  prepared: Record<string, unknown>,
): Promise<void> {
  const expectedPostId = String(input.params.postId ?? '')
  const read = (await deps.call({
    userId: input.userId,
    targetId: input.targetId,
    actionId: 'list_comments',
    params: {
      userId: String(input.params.userId ?? ''),
      postId: expectedPostId,
      count: 50,
    },
  })) as { comments?: Record<string, unknown>[] }
  const comment = read.comments?.find(
    (candidate) => candidate.id === String(input.params.commentId ?? ''),
  )
  const expectedDigest = comment?.contentDigest
  if (
    !comment ||
    comment.postId !== expectedPostId ||
    typeof expectedDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(expectedDigest)
  ) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin comment snapshot is unavailable')
  }
  if (comment.owned === true) {
    prepared.deleteSnapshot = { expectedDigest, targetKind: 'own_comment' }
    return
  }
  const postExpectedDigest = await fetchWeiboOwnedPostDigest(
    deps,
    input,
    'Plugin received-comment target is not an owned post',
  )
  prepared.deleteSnapshot = {
    expectedDigest,
    targetKind: 'received_on_own_post',
    postExpectedDigest,
  }
}

export async function prepareWeiboWriteParams(
  deps: RuntimeFacadeDeps,
  input: WriteParamInput,
): Promise<Record<string, unknown>> {
  if (
    Object.hasOwn(input.params, 'mediaManifest') ||
    Object.hasOwn(input.params, 'editSnapshot') ||
    Object.hasOwn(input.params, 'deleteSnapshot')
  ) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'server-owned Plugin fields are forbidden')
  }
  const prepared: Record<string, unknown> = { ...input.params }
  if (input.actionId === 'create_post') {
    const imagePaths = stringList(input.params.images)
    prepared.mediaManifest = await sealProviderImages(deps, input.userId, imagePaths)
    prepared.text = typeof input.params.text === 'string' ? input.params.text : ''
    if (String(prepared.text).length === 0 && imagePaths.length === 0) {
      throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin post cannot be empty')
    }
  }
  if (input.actionId === 'edit_post' || input.actionId === 'delete_post') {
    const expectedDigest = await fetchWeiboOwnedPostDigest(
      deps,
      input,
      'Plugin owned-post snapshot is unavailable',
    )
    const snapshot = { expectedDigest, owned: true }
    if (input.actionId === 'edit_post') prepared.editSnapshot = snapshot
    else prepared.deleteSnapshot = snapshot
  }
  if (input.actionId === 'delete_comment') {
    await prepareWeiboDeleteComment(deps, input, prepared)
  }
  return prepared
}

async function prepareZhihuOwnedSnapshot(
  deps: RuntimeFacadeDeps,
  input: WriteParamInput,
): Promise<{ expectedDigest: string; owned: true }> {
  const self = (await deps.call({
    userId: input.userId,
    targetId: input.targetId,
    actionId: 'get_self',
    params: {},
  })) as { user?: Record<string, unknown> }
  const selfToken = self.user?.urlToken
  if (typeof selfToken !== 'string' || selfToken.length === 0) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin owned snapshot is unavailable')
  }
  if (input.actionId === 'edit_answer' || input.actionId === 'delete_answer') {
    const expectedId = String(input.params.answerId ?? '')
    const read = (await deps.call({
      userId: input.userId,
      targetId: input.targetId,
      actionId: 'get_answer',
      params: { answerId: expectedId },
    })) as { answer?: Record<string, unknown> }
    const snapshot = zhihuExactTargetSnapshot(read.answer, expectedId, selfToken)
    if (!snapshot) {
      throw new PluginRuntimeFacadeError(
        'BAD_REQUEST',
        'Plugin owned-answer snapshot is unavailable',
      )
    }
    return snapshot
  }
  const expectedAnswerId = String(input.params.answerId ?? '')
  const expectedCommentId = String(input.params.commentId ?? '')
  const read = (await deps.call({
    userId: input.userId,
    targetId: input.targetId,
    actionId: 'list_answer_comments',
    params: { answerId: expectedAnswerId, limit: 50 },
  })) as { comments?: Record<string, unknown>[] }
  const comment = read.comments?.find((candidate) => candidate.id === expectedCommentId)
  if (comment && comment.answerId != null && comment.answerId !== expectedAnswerId) {
    throw new PluginRuntimeFacadeError(
      'BAD_REQUEST',
      'Plugin owned-comment snapshot is unavailable',
    )
  }
  const snapshot = zhihuExactTargetSnapshot(comment, expectedCommentId, selfToken)
  if (!snapshot) {
    throw new PluginRuntimeFacadeError(
      'BAD_REQUEST',
      'Plugin owned-comment snapshot is unavailable',
    )
  }
  return snapshot
}

export async function prepareZhihuWriteParams(
  deps: RuntimeFacadeDeps,
  input: WriteParamInput,
): Promise<Record<string, unknown>> {
  if (Object.hasOwn(input.params, 'snapshot') || Object.hasOwn(input.params, 'mediaManifest')) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'server-owned Plugin fields are forbidden')
  }
  const prepared: Record<string, unknown> = { ...input.params }
  if (
    input.actionId === 'edit_answer' ||
    input.actionId === 'delete_answer' ||
    input.actionId === 'delete_comment'
  ) {
    prepared.snapshot = await prepareZhihuOwnedSnapshot(deps, input)
  }
  if (
    input.actionId === 'create_pin' ||
    input.actionId === 'create_answer' ||
    input.actionId === 'edit_answer' ||
    input.actionId === 'create_article'
  ) {
    const imagePaths = stringList(input.params.images)
    prepared.mediaManifest = await sealProviderImages(deps, input.userId, imagePaths)
    if (input.actionId === 'create_pin') {
      prepared.text = typeof input.params.text === 'string' ? input.params.text : ''
      if (String(prepared.text).length === 0 && imagePaths.length === 0) {
        throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin pin cannot be empty')
      }
    }
  }
  return prepared
}
