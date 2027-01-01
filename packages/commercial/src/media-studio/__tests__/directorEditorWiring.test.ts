import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { Pool, PoolClient } from 'pg'

import type { GrokRunInput, GrokRunner } from '../../grok/visionProxy.js'
import type { StudioBlobStore } from '../blobs.js'
import type { ComposeOp, ComposeSpec } from '../compose/spec.js'
import type { ComposeRunnerLike } from '../orchestrator/compose.js'
import type { ExecuteDeps } from '../orchestrator/executeHelpers.js'
import type { ProviderRegistry } from '../providers/registry.js'
import type { StudioTask } from '../queue.js'
import { planCut, prepareCut } from '../workflow/composeCutPlan.js'
import {
  DirectorTagStreamParser,
  buildDirectorSystemPrompt,
  executeDirectorTool,
} from '../workflow/directorStream.js'
import { executeWorkflowNodeTask } from '../workflow/runner.js'
import { StudioWorkflowStore } from '../workflow/store.js'
import type { WorkflowEdge, WorkflowNode, WorkflowTimeline } from '../workflow/types.js'

const USER_ID = '247'
const PROJECT_ID = '11111111-2222-4333-8444-555555555555'
const VID1_ID = 'aaaaaaaa-0001-4000-8000-000000000001'
const VID2_ID = 'aaaaaaaa-0002-4000-8000-000000000002'
const CUT_ID = 'aaaaaaaa-0003-4000-8000-000000000003'
const TAKE1_ID = 'bbbbbbbb-0001-4000-8000-000000000001'
const TAKE2_ID = 'bbbbbbbb-0002-4000-8000-000000000002'

const FAKE_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
])
const FAKE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const TEST_USAGE = {
  input_tokens: 100,
  output_tokens: 50,
  reasoning_output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
}

interface HarnessNode {
  id: string
  project_id: string
  kind: WorkflowNode['kind']
  label: string
  pos_x: number
  pos_y: number
  config: Record<string, unknown>
  status: WorkflowNode['status']
  stale: boolean
  active_take_id: string | null
  output_data: Record<string, unknown> | null
  last_error: string | null
  progress: number
  progress_label: string
  group_id: string | null
  created_at: Date
  updated_at: Date
}

interface HarnessEdge {
  id: string
  project_id: string
  source_node_id: string
  source_port: string
  target_node_id: string
  target_port: string
  created_at: Date
}

interface HarnessTake {
  id: string
  project_id: string
  owner_kind: string
  owner_id: string
  version: number
  provider: string
  model: string
  op: string
  status: string
  blob_sha: string | null
  cost_credits: string
  meta: Record<string, unknown>
  created_at: Date
}

async function createWiringHarness(opts?: {
  cutConfig?: Record<string, unknown>
  initialTimeline?: Partial<WorkflowTimeline>
  grokCreditsPerCall?: bigint
  loudnormStderr?: string
}) {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-wiring-test-'))
  const blobDir = join(workDir, 'blobs')
  await mkdir(blobDir, { recursive: true })

  const sha1 = createHash('sha256').update('clip-1-bytes').digest('hex')
  const sha2 = createHash('sha256').update('clip-2-bytes').digest('hex')
  const blobPaths = new Map<string, { path: string; mime: string }>([
    [sha1, { path: join(blobDir, `${sha1}.mp4`), mime: 'video/mp4' }],
    [sha2, { path: join(blobDir, `${sha2}.mp4`), mime: 'video/mp4' }],
  ])
  await writeFile(blobPaths.get(sha1)!.path, FAKE_MP4)
  await writeFile(blobPaths.get(sha2)!.path, FAKE_MP4)

  const now = new Date()
  const project = {
    id: PROJECT_ID,
    user_id: USER_ID,
    title: '剪辑接线测试项目',
    brief: '双镜科技短片',
    aspect: '16:9' as const,
    status: 'draft',
    target_sec: 10,
    autonomy: 'max' as const,
    budget_credits: '5000',
    spent_credits: '0',
    reserved_credits: '0',
    settings: {
      directorModel: 'antigravity-gemini-4-neon',
      ...(opts?.initialTimeline ? { workflowTimeline: opts.initialTimeline } : {}),
    } as Record<string, unknown>,
  }

  const nodes = new Map<string, HarnessNode>([
    [
      VID1_ID,
      {
        id: VID1_ID,
        project_id: PROJECT_ID,
        kind: 'gen_video',
        label: '镜头 01 视频',
        pos_x: 100,
        pos_y: 100,
        config: { durationSec: 5 },
        status: 'succeeded',
        stale: false,
        active_take_id: TAKE1_ID,
        output_data: { mediaKind: 'video', blobSha: sha1, mime: 'video/mp4', durationMs: 5000 },
        last_error: null,
        progress: 100,
        progress_label: '已完成',
        group_id: null,
        created_at: new Date(now.getTime() + 1),
        updated_at: now,
      },
    ],
    [
      VID2_ID,
      {
        id: VID2_ID,
        project_id: PROJECT_ID,
        kind: 'gen_video',
        label: '镜头 02 视频',
        pos_x: 100,
        pos_y: 400,
        config: { durationSec: 6 },
        status: 'succeeded',
        stale: false,
        active_take_id: TAKE2_ID,
        output_data: { mediaKind: 'video', blobSha: sha2, mime: 'video/mp4', durationMs: 6000 },
        last_error: null,
        progress: 100,
        progress_label: '已完成',
        group_id: null,
        created_at: new Date(now.getTime() + 2),
        updated_at: now,
      },
    ],
    [
      CUT_ID,
      {
        id: CUT_ID,
        project_id: PROJECT_ID,
        kind: 'compose_cut',
        label: '成片合成',
        pos_x: 500,
        pos_y: 250,
        config: {
          resolution: '1080p',
          subtitles: 'none',
          ducking: true,
          grade: 'none',
          seamTrimSec: 0,
          transition: 'auto',
          transitionDurSec: 0.35,
          keepVideoAudio: false,
          ...(opts?.cutConfig ?? {}),
        },
        status: 'idle',
        stale: false,
        active_take_id: null,
        output_data: null,
        last_error: null,
        progress: 0,
        progress_label: '',
        group_id: null,
        created_at: new Date(now.getTime() + 3),
        updated_at: now,
      },
    ],
  ])

  const edges = new Map<string, HarnessEdge>([
    [
      'eeeeeeee-0001-4000-8000-000000000001',
      {
        id: 'eeeeeeee-0001-4000-8000-000000000001',
        project_id: PROJECT_ID,
        source_node_id: VID1_ID,
        source_port: 'video',
        target_node_id: CUT_ID,
        target_port: 'video',
        created_at: new Date(now.getTime() + 1),
      },
    ],
    [
      'eeeeeeee-0002-4000-8000-000000000002',
      {
        id: 'eeeeeeee-0002-4000-8000-000000000002',
        project_id: PROJECT_ID,
        source_node_id: VID2_ID,
        source_port: 'video',
        target_node_id: CUT_ID,
        target_port: 'video',
        created_at: new Date(now.getTime() + 2),
      },
    ],
  ])

  const takes = new Map<string, HarnessTake>([
    [
      TAKE1_ID,
      {
        id: TAKE1_ID,
        project_id: PROJECT_ID,
        owner_kind: 'shot_video',
        owner_id: VID1_ID,
        version: 1,
        provider: 'flow-video',
        model: 'omni-1.2-flash',
        op: 'video.from_image',
        status: 'succeeded',
        blob_sha: sha1,
        cost_credits: '0',
        meta: { durationMs: 5000 },
        created_at: now,
      },
    ],
    [
      TAKE2_ID,
      {
        id: TAKE2_ID,
        project_id: PROJECT_ID,
        owner_kind: 'shot_video',
        owner_id: VID2_ID,
        version: 1,
        provider: 'flow-video',
        model: 'omni-1.2-flash',
        op: 'video.from_image',
        status: 'succeeded',
        blob_sha: sha2,
        cost_credits: '0',
        meta: { durationMs: 6000 },
        created_at: now,
      },
    ],
  ])

  const enqueuedTasks: Array<{ id: string; kind: string; payload: Record<string, unknown> }> = []
  const grokCredits = opts?.grokCreditsPerCall ?? 0n

  const query = async (sqlRaw: string, params: unknown[] = []) => {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim()
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT 1 FROM studio_tasks WHERE id = $1')) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 }
    }
    if (sql.includes('FROM usage_records ur JOIN credit_ledger cl')) {
      return { rows: [{ debited: grokCredits.toString() }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT 1 FROM studio_projects WHERE id = $1 FOR UPDATE')) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT id FROM studio_projects WHERE id = $1 FOR UPDATE')) {
      return { rows: [{ id: PROJECT_ID }], rowCount: 1 }
    }
    if (sql.includes('FROM studio_projects') && sql.includes('WHERE id = $1')) {
      if (String(params[0]) !== PROJECT_ID) return { rows: [], rowCount: 0 }
      return { rows: [{ ...project }], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_projects SET settings =') && sql.includes('workflowTimeline')) {
      project.settings = {
        ...project.settings,
        workflowTimeline: JSON.parse(String(params[1])),
      }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith("UPDATE studio_projects SET status = 'done'")) {
      project.status = 'done'
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_projects SET spent_credits =')) {
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS n FROM studio_workflow_nodes')) {
      return { rows: [{ n: nodes.size }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT id FROM studio_takes WHERE project_id=$1 AND id=ANY')) {
      const rows = [...takes.values()].filter(t => t.project_id === params[0] && t.status === 'succeeded' &&
        t.blob_sha && (params[1] as string[]).includes(t.id)).map(t => ({ id: t.id }))
      return { rows, rowCount: rows.length }
    }
    if (sql.startsWith('SELECT * FROM studio_workflow_nodes WHERE project_id = $1')) {
      return {
        rows: [...nodes.values()].sort((a, b) => a.created_at.getTime() - b.created_at.getTime()),
        rowCount: nodes.size,
      }
    }
    if (sql.startsWith('SELECT * FROM studio_workflow_edges WHERE project_id = $1')) {
      return {
        rows: [...edges.values()].sort((a, b) => a.created_at.getTime() - b.created_at.getTime()),
        rowCount: edges.size,
      }
    }
    if (sql.startsWith('SELECT * FROM studio_director_turns WHERE project_id = $1')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('DELETE FROM studio_workflow_nodes')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('DELETE FROM studio_workflow_edges')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('INSERT INTO studio_workflow_nodes(')) {
      const id = String(params[0])
      const prev = nodes.get(id)
      nodes.set(id, {
        id,
        project_id: PROJECT_ID,
        kind: params[2] as WorkflowNode['kind'],
        label: String(params[3]),
        pos_x: Number(params[4]) || 0,
        pos_y: Number(params[5]) || 0,
        config: JSON.parse(String(params[6])),
        status: prev?.status ?? 'idle',
        stale: Boolean(params[8]),
        active_take_id: (params[9] as string | null) ?? prev?.active_take_id ?? null,
        output_data: prev?.output_data ?? null,
        last_error: prev?.last_error ?? null,
        progress: prev?.progress ?? 0,
        progress_label: prev?.progress_label ?? '',
        group_id: (params[10] as string | null) ?? null,
        created_at: prev?.created_at ?? new Date(),
        updated_at: new Date(),
      })
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO studio_workflow_edges(')) {
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_workflow_nodes SET stale = TRUE')) {
      const ids = (params[1] as string[]) ?? []
      for (const id of ids) {
        const n = nodes.get(id)
        if (n && n.status === 'succeeded') n.stale = true
      }
      return { rows: [], rowCount: ids.length }
    }
    if (sql.startsWith("UPDATE studio_workflow_nodes SET status = 'queued'")) {
      const n = nodes.get(String(params[0]))
      if (n) {
        n.status = 'queued'
        n.stale = false
        n.progress = 0
        n.progress_label = String(params[2])
      }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith("UPDATE studio_workflow_nodes SET status = 'succeeded'")) {
      const n = nodes.get(String(params[0]))
      if (n) {
        n.status = 'succeeded'
        n.stale = false
        n.progress = 100
        n.progress_label = String(params[2])
        n.active_take_id = (params[3] as string | null) ?? null
        n.output_data = JSON.parse(String(params[4]))
      }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_workflow_nodes SET progress =')) {
      const n = nodes.get(String(params[0]))
      if (n) {
        n.progress = Number(params[2]) || 0
        n.progress_label = String(params[3] ?? '')
      }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('SELECT id::text AS id, blob_sha FROM studio_takes WHERE project_id = $1 AND id = ANY')) {
      const ids = new Set((params[1] as string[]) ?? [])
      const rows = [...takes.values()]
        .filter((t) => ids.has(t.id))
        .map((t) => ({ id: t.id, blob_sha: t.blob_sha }))
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM studio_takes t LEFT JOIN studio_blobs b') && sql.includes('t.id = ANY')) {
      const ids = new Set((params[1] as string[]) ?? [])
      const rows = [...takes.values()]
        .filter((t) => ids.has(t.id))
        .map((t) => ({
          id: t.id,
          blob_sha: t.blob_sha,
          mime: 'video/mp4',
          meta: t.meta,
          version: t.version,
        }))
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM studio_takes t LEFT JOIN studio_blobs b') && sql.includes("t.owner_kind = 'final'")) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM studio_takes t LEFT JOIN studio_blobs b') && sql.includes('WHERE t.id = $1')) {
      const t = takes.get(String(params[0]))
      return t
        ? {
            rows: [
              {
                id: t.id,
                blob_sha: t.blob_sha,
                provider: t.provider,
                model: t.model,
                op: t.op,
                meta: t.meta,
                provider_ref: null,
                mime: 'video/mp4',
              },
            ],
            rowCount: 1,
          }
        : { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM studio_assets')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT COALESCE(MAX(version), 0) + 1 AS next FROM studio_takes')) {
      return { rows: [{ next: takes.size + 1 }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO studio_takes(')) {
      // The runner supplies the take id in $1 and uses it again at settlement.
      const id = String(params[0])
      takes.set(id, {
        id,
        project_id: String(params[1]),
        owner_kind: String(params[2]),
        owner_id: String(params[3]),
        version: Number(params[4]) || 1,
        provider: String(params[5]),
        model: String(params[6]),
        op: String(params[7]),
        status: 'running',
        blob_sha: null,
        cost_credits: '0',
        meta: JSON.parse(String(params[10])),
        created_at: new Date(),
      })
      return { rows: [{ id }], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_takes SET status =')) {
      const t = takes.get(String(params[0]))
      assert.ok(t, 'settlement must reference the same take id used on insert')
      t.status = 'succeeded'
      t.blob_sha = (params[1] as string | null) ?? null
      t.cost_credits = String(params[2] ?? '0')
      t.meta = { ...t.meta, ...JSON.parse(String(params[5] ?? '{}')) }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('SELECT id::text AS id, payload->>\'nodeId\' AS node_id FROM studio_tasks')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('INSERT INTO studio_tasks(')) {
      const id = randomUUID()
      const payload = JSON.parse(String(params[3])) as Record<string, unknown>
      enqueuedTasks.push({ id, kind: String(params[1]), payload })
      return { rows: [{ id, created: true }], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_tasks SET')) {
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO studio_events(')) {
      return { rows: [{ id: '1' }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }

  const client = { query, release: () => {} } as unknown as PoolClient
  const pool = {
    query,
    connect: async () => client,
  } as unknown as Pool

  const blobs = {
    open: async (_userId: bigint, sha: string) => blobPaths.get(sha) ?? null,
    openCatalog: async () => null,
    put: async (args: { mime: string }) => {
      const sha = createHash('sha256').update(`${randomUUID()}-${args.mime}`).digest('hex')
      const outPath = join(blobDir, `${sha}.bin`)
      await writeFile(outPath, FAKE_MP4)
      blobPaths.set(sha, { path: outPath, mime: args.mime })
      return { sha, bytes: FAKE_MP4.length }
    },
  } as unknown as StudioBlobStore

  const composeSpecs: ComposeSpec[] = []
  const composeOps: ComposeOp['op'][] = []
  let lastComposeDurationSec = 10

  const compose: ComposeRunnerLike = {
    configured: () => true,
    prepare: async (jobId: string) => {
      const dir = join(workDir, 'jobs', jobId)
      const inDir = join(dir, 'in')
      const outDir = join(dir, 'out')
      await mkdir(inDir, { recursive: true })
      await mkdir(outDir, { recursive: true })
      return { inDir, outDir }
    },
    run: async (jobId: string, op: ComposeOp) => {
      composeOps.push(op.op)
      const outDir = join(workDir, 'jobs', jobId, 'out')
      await mkdir(outDir, { recursive: true })
      if (op.op === 'probe') {
        const isFinal = op.file === 'final.mp4'
        const dur = isFinal ? lastComposeDurationSec : 5
        return {
          outputs: [],
          stdoutJson: {
            format: { duration: String(dur) },
            streams: [
              { codec_type: 'video', width: 1920, height: 1080, duration: String(dur) },
              { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 },
            ],
          },
        }
      }
      if (op.op === 'scene_detect') {
        return {
          outputs: [],
          stderrText: [
            '[blackdetect @ 0x1] black_start:0 black_end:0.35 black_duration:0.35',
            '[scdet @ 0x1] lavfi.scd.score: 28.4, lavfi.scd.time: 2.50',
          ].join('\n'),
        }
      }
      if (op.op === 'loudnorm_measure') {
        return {
          outputs: [],
          stderrText:
            opts?.loudnormStderr ??
            JSON.stringify({
              input_i: '-16.10',
              input_tp: '-1.60',
              input_lra: '6.20',
              input_thresh: '-26.50',
              target_offset: '0.10',
            }),
        }
      }
      if (op.op === 'review_proxy') {
        const p = join(outDir, 'review.mp4')
        await writeFile(p, FAKE_MP4)
        return { outputs: [{ name: 'review.mp4', path: p, bytes: FAKE_MP4.length }] }
      }
      if (op.op === 'frames') {
        const outs = []
        for (let i = 0; i < op.times.length; i++) {
          const p = join(outDir, `frame-${i}.png`)
          await writeFile(p, FAKE_PNG)
          outs.push({ name: `frame-${i}.png`, path: p, bytes: FAKE_PNG.length })
        }
        return { outputs: outs }
      }
      if (op.op === 'compose') {
        composeSpecs.push(structuredClone(op.spec))
        lastComposeDurationSec = op.spec.clips.reduce((s, c) => s + (c.outSec - c.inSec), 0)
        const p = join(outDir, 'final.mp4')
        await writeFile(p, FAKE_MP4)
        return { outputs: [{ name: 'final.mp4', path: p, bytes: FAKE_MP4.length }] }
      }
      return { outputs: [] }
    },
    cleanup: async (jobId: string) => {
      await rm(join(workDir, 'jobs', jobId), { recursive: true, force: true })
    },
  }

  const providers = {
    get: () => undefined,
    candidates: () => [],
    describe: () => ({ kinds: [] }),
  } as unknown as ProviderRegistry

  const task: StudioTask = {
    id: randomUUID(),
    projectId: PROJECT_ID,
    kind: 'workflow_node',
    payload: { nodeId: CUT_ID, runId: 'run-wiring-1' },
    epoch: 1,
    attempts: 1,
    leaseOwner: 'test-worker',
    reservedCredits: 0n,
    execRequestId: 'req-wiring-1',
  } as unknown as StudioTask

  return {
    workDir,
    pool,
    blobs,
    compose,
    providers,
    project,
    nodes,
    takes,
    enqueuedTasks,
    composeSpecs,
    composeOps,
    task,
    cleanup: () => rm(workDir, { recursive: true, force: true }),
  }
}

describe('P0 Studio Editor Agent wiring', () => {
  it('DirectorTagStreamParser parses run_editor_agent across split chunks without leaking tags', () => {
    const parser = new DirectorTagStreamParser()
    const payload =
      '马上为您调用剪辑专家。<studio_tool>{"tool":"run_editor_agent","title":"自动精剪时间轴","args":{"composeNodeId":"n3","style":"rhythmic","instructions":"去掉片头黑场并做紧凑硬切","triggerCompose":true,"includeOtio":true}}</studio_tool>正在处理中。'
    let visible = ''
    for (let i = 0; i < payload.length; i += 7) {
      visible += parser.push(payload.slice(i, i + 7))
    }
    visible += parser.flush()
    assert.equal(visible, '马上为您调用剪辑专家。正在处理中。')
    assert.equal(parser.toolCalls.length, 1)
    const call = parser.toolCalls[0]?.call
    if (!call) throw new Error('expected parsed run_editor_agent call')
    assert.equal(call.tool, 'run_editor_agent')
    assert.equal(call.title, '自动精剪时间轴')
    assert.deepEqual(call.args, {
      composeNodeId: 'n3',
      style: 'rhythmic',
      instructions: '去掉片头黑场并做紧凑硬切',
      triggerCompose: true,
      includeOtio: true,
    })

    const sys = buildDirectorSystemPrompt()
    assert.ok(sys.includes('run_editor_agent'))
    assert.ok(sys.includes('editMode: "ai_first_cut"'))
    assert.ok(sys.includes('studio-editor'))
  })

  it('composeCutPlan keeps direct request snapshot clean while surfacing optional editMode and loudnormTwoPass', () => {
    const baseNode = (config: Record<string, unknown>): WorkflowNode => ({
      id: CUT_ID,
      projectId: PROJECT_ID,
      kind: 'compose_cut',
      label: '成片合成',
      position: { x: 0, y: 0 },
      config,
      status: 'idle',
      stale: false,
      activeTakeId: null,
      outputData: null,
      lastError: null,
      progress: 0,
      progressLabel: '',
      groupId: null,
      createdAt: '',
      updatedAt: '',
    })
    const makeInput = (config: Record<string, unknown>) => ({
      node: baseNode(config),
      projectAspect: '16:9' as const,
      projectSettings: {},
      nodes: [] as WorkflowNode[],
      edges: [] as WorkflowEdge[],
      inputs: {
        videos: [
          {
            nodeId: VID1_ID,
            nodeKind: 'gen_video' as const,
            blobSha: 'a'.repeat(64),
            takeId: TAKE1_ID,
            port: 'video',
            label: '镜头1',
            durationMs: 4000,
            mime: 'video/mp4',
          },
        ],
        audios: [],
        cues: [],
      },
    })

    const directInput = makeInput({ editMode: 'direct' })
    const directPlan = planCut(directInput, prepareCut(directInput), new Map())
    assert.equal('editMode' in directPlan.request, false)
    assert.equal('loudnormTwoPass' in directPlan.request, false)

    const aiInput = makeInput({ editMode: 'ai_first_cut', loudnormTwoPass: true })
    const aiPlan = planCut(aiInput, prepareCut(aiInput), new Map())
    assert.equal(aiPlan.request.editMode, 'ai_first_cut')
    assert.equal(aiPlan.request.loudnormTwoPass, true)
  })

  it('executeDirectorTool dispatches run_editor_agent, writes timeline, triggers single compose run and tracks credits', async () => {
    const h = await createWiringHarness({ grokCreditsPerCall: 12n })
    try {
      const store = new StudioWorkflowStore(h.pool)
      const kicked: string[] = []
      const grok: GrokRunner = async (req) => ({
        text: JSON.stringify({
          editSummary: '裁去首镜 0.4s 起幅黑场，紧凑硬切衔接',
          beatSyncApplied: false,
          jlCutNotes: [],
          issuesFound: ['首镜前 0.35s 为黑场'],
          clips: [
            { nodeId: VID1_ID, inSec: 0.4, outSec: 4.8, transition: 'cut', volume: 1 },
            { nodeId: VID2_ID, inSec: 0.2, outSec: 5.5, transition: 'fade', volume: 1 },
          ],
          audioTracks: [],
        }),
        model: req.model ?? 'antigravity-gemini-4-neon',
        usage: TEST_USAGE,
        requestId: req.requestId,
      })

      const res = await executeDirectorTool(
        {
          tool: 'run_editor_agent',
          args: {
            composeNodeId: 'n3',
            style: 'tight',
            instructions: '紧凑剪辑',
            triggerCompose: true,
            includeOtio: true,
          },
        },
        {
          pool: h.pool,
          store,
          providers: h.providers,
          compose: h.compose,
          blobs: h.blobs,
          grok,
          directorModel: 'antigravity-gemini-4-neon',
          userId: USER_ID,
          projectId: PROJECT_ID,
          kick: (pid) => kicked.push(pid),
          aliasToId: new Map([
            ['n1', VID1_ID],
            ['n2', VID2_ID],
            ['n3', CUT_ID],
          ]),
        },
      )

      assert.equal(res.ok, true, res.summary)
      assert.equal(res.costCredits, 12n)
      assert.deepEqual(kicked, [PROJECT_ID])
      assert.equal(h.enqueuedTasks.length, 1)
      assert.equal(h.enqueuedTasks[0]?.payload.nodeId, CUT_ID)
      assert.deepEqual(res.graphUpdate?.queuedNodeIds, [CUT_ID])
      assert.ok(res.data?.otio, 'includeOtio: true must attach OTIO document')
      const savedTimeline = h.project.settings.workflowTimeline as WorkflowTimeline
      assert.equal(savedTimeline.editedBy, 'editor_agent')
      assert.equal(savedTimeline.clips[0]?.inSec, 0.4)

      // triggerCompose: false must not enqueue a new compose run
      const beforeTasks = h.enqueuedTasks.length
      const resNoRun = await executeDirectorTool(
        {
          tool: 'run_editor_agent',
          args: { composeNodeId: CUT_ID, triggerCompose: false },
        },
        {
          pool: h.pool,
          store,
          providers: h.providers,
          compose: h.compose,
          blobs: h.blobs,
          grok,
          directorModel: 'antigravity-gemini-4-neon',
          userId: USER_ID,
          projectId: PROJECT_ID,
          kick: (pid) => kicked.push(pid),
        },
      )
      assert.equal(resNoRun.ok, true)
      assert.equal(h.enqueuedTasks.length, beforeTasks)
    } finally {
      await h.cleanup()
    }
  })

  it('compose_cut editMode=direct makes zero LLM calls', async () => {
    const h = await createWiringHarness({ cutConfig: { editMode: 'direct' } })
    try {
      let grokCalls = 0
      const grok: GrokRunner = async () => {
        grokCalls++
        throw new Error('must not call grok in direct mode')
      }
      const deps: ExecuteDeps = {
        pool: h.pool,
        blobs: h.blobs,
        providers: h.providers,
        compose: h.compose,
        grok,
        systemVoices: async () => [],
      }
      await executeWorkflowNodeTask(deps, h.task, new AbortController().signal)
      assert.equal(grokCalls, 0)
      assert.equal(h.composeSpecs.length, 1)
      const out = h.nodes.get(CUT_ID)?.output_data
      assert.equal(out?.editorReport, undefined)
      assert.equal(out?.finalAvReview, undefined)
    } finally {
      await h.cleanup()
    }
  })

  it('compose_cut editMode=ai_first_cut edits blank timeline, skips user-locked timeline, and degrades gracefully on LLM failure', async () => {
    // 1. Blank timeline -> invokes editor agent + writes timeline + runs final AV review
    const h1 = await createWiringHarness({ cutConfig: { editMode: 'ai_first_cut' } })
    try {
      const prompts: string[] = []
      const grok: GrokRunner = async (req: GrokRunInput) => {
        prompts.push(req.prompt)
        if (prompts.length === 1) {
          return {
            text: JSON.stringify({
              editSummary: '去除镜头1片头0.5s黑场并采用胶片影调',
              beatSyncApplied: false,
              jlCutNotes: [],
              issuesFound: [],
              clips: [
                { nodeId: VID1_ID, inSec: 0.5, outSec: 4.5, transition: 'cut', volume: 1 },
                { nodeId: VID2_ID, inSec: 0.0, outSec: 5.0, transition: 'fade', volume: 1 },
              ],
              audioTracks: [],
              composeSettings: { grade: 'film' },
            }),
            model: req.model ?? 'antigravity-gemini-4-neon',
            usage: TEST_USAGE,
            requestId: req.requestId,
          }
        }
        return {
          text: JSON.stringify({
            verdict: 'pass',
            summary: '成片起尾干净，转场顺滑',
            issues: [],
          }),
          model: req.model ?? 'antigravity-gemini-4-neon',
          usage: TEST_USAGE,
          requestId: req.requestId,
        }
      }
      await executeWorkflowNodeTask(
        {
          pool: h1.pool,
          blobs: h1.blobs,
          providers: h1.providers,
          compose: h1.compose,
          grok,
          systemVoices: async () => [],
        },
        h1.task,
        new AbortController().signal,
      )
      assert.equal(prompts.length, 2, 'should call editor agent once and final AV review once')
      assert.equal(h1.composeSpecs.length, 1)
      assert.equal(h1.composeSpecs[0]?.clips[0]?.inSec, 0.5)
      assert.equal(h1.composeSpecs[0]?.grade, 'film')
      const savedTimeline = h1.project.settings.workflowTimeline as WorkflowTimeline
      assert.equal(savedTimeline.editedBy, 'editor_agent')
      const out = h1.nodes.get(CUT_ID)?.output_data as Record<string, unknown>
      assert.ok(out.editorReport)
      assert.deepEqual(
        (out.finalAvReview as Record<string, unknown>)?.verdict,
        'pass',
      )
      assert.equal((out.finalAvReview as Record<string, unknown>)?.autoPolished, false)
      assert.match(prompts[0]!, /双镜科技短片/)
      assert.match(prompts[1]!, /镜头时间表/)
      assert.equal((out.finalAvReview as Record<string, unknown>).takeId, out.takeId)
      assert.equal((out.finalAvReview as Record<string, unknown>).blobSha, out.blobSha)
    } finally {
      await h1.cleanup()
    }

    // 2. User-locked timeline -> skips editor agent, preserves exact manual cuts
    const manualTimeline: WorkflowTimeline = {
      composeNodeId: CUT_ID,
      editedBy: 'user',
      subtitles: 'none',
      resolution: '1080p',
      clips: [
        { id: 'c1', nodeId: VID1_ID, label: '镜头1', inSec: 1.2, outSec: 3.8, durationSec: 5, transition: 'cut' },
        { id: 'c2', nodeId: VID2_ID, label: '镜头2', inSec: 0.5, outSec: 4.5, durationSec: 6, transition: 'cut' },
      ],
      audioTracks: [],
    }
    const h2 = await createWiringHarness({
      cutConfig: { editMode: 'ai_first_cut', verifyFinalCut: false },
      initialTimeline: manualTimeline,
    })
    try {
      let grokCalls = 0
      const grok: GrokRunner = async () => {
        grokCalls++
        throw new Error('must skip editor agent when user locked timeline')
      }
      await executeWorkflowNodeTask(
        {
          pool: h2.pool,
          blobs: h2.blobs,
          providers: h2.providers,
          compose: h2.compose,
          grok,
          systemVoices: async () => [],
        },
        h2.task,
        new AbortController().signal,
      )
      assert.equal(grokCalls, 0)
      assert.equal(h2.composeSpecs[0]?.clips[0]?.inSec, 1.2)
      assert.equal(h2.composeSpecs[0]?.clips[0]?.outSec, 3.8)
    } finally {
      await h2.cleanup()
    }

    // 3. Editor LLM failure -> warns and gracefully degrades to deterministic FFmpeg export
    const h3 = await createWiringHarness({
      cutConfig: { editMode: 'ai_first_cut', verifyFinalCut: false },
    })
    try {
      const grok: GrokRunner = async () => {
        throw new Error('upstream LLM 503 unavailable')
      }
      await executeWorkflowNodeTask(
        {
          pool: h3.pool,
          blobs: h3.blobs,
          providers: h3.providers,
          compose: h3.compose,
          grok,
          systemVoices: async () => [],
        },
        h3.task,
        new AbortController().signal,
      )
      assert.equal(h3.composeSpecs.length, 1, 'must still export via deterministic FFmpeg')
      assert.equal(h3.nodes.get(CUT_ID)?.status, 'succeeded')
    } finally {
      await h3.cleanup()
    }
  })

  it('retains a rendered cut without claiming a pass or rerendering on an invalid final review', async () => {
    const h = await createWiringHarness({ cutConfig: { editMode: 'ai_first_cut' }, grokCreditsPerCall: 3n })
    try {
      let calls = 0
      const grok: GrokRunner = async req => ({
        text: ++calls === 1
          ? JSON.stringify({ clips: [{ nodeId: VID1_ID, inSec: 0, outSec: 5 }] })
          : JSON.stringify({ verdict: 'fail', suggestedClipTrims: [{ clipIndex: 0, inSec: 1 }] }),
        model: req.model ?? 'antigravity-gemini-4-neon',
        requestId: req.requestId,
        usage: TEST_USAGE,
      })
      await executeWorkflowNodeTask(
        { pool: h.pool, blobs: h.blobs, providers: h.providers, compose: h.compose, grok, systemVoices: async () => [] },
        h.task, new AbortController().signal,
      )
      assert.equal(calls, 2)
      assert.equal(h.composeSpecs.length, 1)
      assert.equal(h.nodes.get(CUT_ID)?.status, 'succeeded')
      const out = h.nodes.get(CUT_ID)?.output_data as Record<string, unknown>
      const review = out.finalAvReview as Record<string, unknown>
      assert.equal(review.verdict, 'unverified')
      assert.equal(review.autoPolished, false)
      assert.equal(review.audioInspected, false)
    } finally {
      await h.cleanup()
    }
  })

  it('binds cross-shot notes to the exact rendered take without an extra invocation, trim or re-roll', async () => {
    const h = await createWiringHarness({ cutConfig: { editMode: 'ai_first_cut' } })
    try {
      h.nodes.get(VID2_ID)!.config = { durationSec: 6, castRefs: ['dad:older'], castSummary: '父亲，58岁，白发' }
      const prompts: string[] = []
      const grok: GrokRunner = async req => {
        prompts.push(req.prompt)
        return {
          text: JSON.stringify(prompts.length === 1 ? {
            clips: [{ nodeId: VID1_ID, inSec: 0, outSec: 2 }, { nodeId: VID2_ID, inSec: 1, outSec: 4 }],
          } : {
            verdict: 'fail', summary: '二十年后鬓角未变',
            continuity: [{ category: 'age', atSec: 3.5, compareSec: 0.5, evidence: '鬓角仍为黑色', suggestion: '只复查第二镜' }],
            suggestedClipTrims: [{ clipIndex: 0, issueAtSec: 0.1, inSec: 0.3 }],
          }), model: req.model!, requestId: req.requestId, usage: TEST_USAGE,
        }
      }
      await executeWorkflowNodeTask(
        { pool: h.pool, blobs: h.blobs, providers: h.providers, compose: h.compose, grok, systemVoices: async () => [] },
        h.task, new AbortController().signal,
      )
      assert.equal(prompts.length, 2)
      assert.match(prompts[1]!, /父亲，58岁，白发/)
      assert.equal(h.composeSpecs.length, 1)
      const out = h.nodes.get(CUT_ID)!.output_data!
      const review = out.finalAvReview as Record<string, unknown>
      assert.equal(review.autoPolished, false)
      assert.equal(review.blobSha, out.blobSha)
      assert.equal(review.takeId, out.takeId)
      assert.deepEqual(h.takes.get(String(out.takeId))?.meta.finalAvReview, review)
      const [finding] = review.continuity as { number: number; compare: { number: number } }[]
      assert.equal(finding!.number, 2)
      assert.equal(finding!.compare.number, 1)
    } finally {
      await h.cleanup()
    }
  })

  it('compose_cut runs post-render AV review with at most 1 auto-polish rerun and supports two-pass loudnorm', async () => {
    const h = await createWiringHarness({
      cutConfig: { editMode: 'ai_first_cut', loudnormTwoPass: true },
      loudnormStderr: JSON.stringify({
        input_i: '-11.20',
        input_tp: '-0.40',
        input_lra: '7.50',
        input_thresh: '-21.80',
        target_offset: '0.25',
      }),
    })
    try {
      let grokCall = 0
      const grok: GrokRunner = async (req) => {
        grokCall++
        if (grokCall === 1) {
          return {
            text: JSON.stringify({
              editSummary: '初版自动精剪',
              beatSyncApplied: false,
              jlCutNotes: [],
              issuesFound: [],
              clips: [
                { nodeId: VID1_ID, inSec: 0, outSec: 5, transition: 'cut', volume: 1 },
                { nodeId: VID2_ID, inSec: 0, outSec: 6, transition: 'cut', volume: 1 },
              ],
              audioTracks: [],
            }),
            model: req.model ?? 'antigravity-gemini-4-neon',
            usage: TEST_USAGE,
            requestId: req.requestId,
          }
        }
        // Final AV review returns verdict=fail with suggested trims (including one tight trim to test 0.5s clamp)
        return {
          text: JSON.stringify({
            verdict: 'fail',
            summary: '第1镜片头仍有0.6s残余黑帧，建议收紧入点',
            issues: ['第1镜片头0.6s黑帧'],
            suggestedClipTrims: [
              { clipIndex: 0, issueAtSec: 0.1, inSec: 0.6, reason: '裁掉片头黑帧' },
              { nodeId: VID2_ID, inSec: 5.8, outSec: 5.9, reason: '测试0.5s最短时长夹紧' },
            ],
          }),
          model: req.model ?? 'antigravity-gemini-4-neon',
          usage: TEST_USAGE,
          requestId: req.requestId,
        }
      }

      await executeWorkflowNodeTask(
        {
          pool: h.pool,
          blobs: h.blobs,
          providers: h.providers,
          compose: h.compose,
          grok,
          systemVoices: async () => [],
        },
        h.task,
        new AbortController().signal,
      )

      // 1st compose + 2nd pass loudnorm + polish 1st compose + polish 2nd pass loudnorm
      // Crucially, grok is called ONLY twice (1 editor + 1 AV review, never a 2nd review loop!)
      assert.equal(grokCall, 2, 'must never loop AV review beyond 1 round')
      const measuredSpecs = h.composeSpecs.filter((s) => s.loudness?.measured !== undefined)
      assert.ok(measuredSpecs.length >= 1, 'two-pass loudnorm must inject measured stats')
      assert.equal(measuredSpecs[0]?.loudness?.measured?.inputI, -11.2)

      // Last compose spec reflects the clamped polish trims
      const finalSpec = h.composeSpecs.at(-1)!
      assert.equal(finalSpec.clips[0]?.inSec, 0.6)
      assert.equal(finalSpec.clips[0]?.outSec, 5, 'a head defect must not also cut the tail')
      assert.ok(
        finalSpec.clips[1]!.outSec - finalSpec.clips[1]!.inSec >= 0.5,
        'polished clip duration must be strictly clamped to >= 0.5s',
      )

      const out = h.nodes.get(CUT_ID)?.output_data as Record<string, unknown>
      const review = out.finalAvReview as Record<string, unknown>
      assert.equal(review.verdict, 'unverified', 'the original fail verdict does not belong to the re-rendered take')
      assert.equal(review.autoPolished, true)
      assert.equal(review.audioInspected, false)
      assert.deepEqual(review.changedClips, [1], 'proxy covers only the first 5 seconds')
      assert.deepEqual(review.recheckSpans, [{ number: 1, startSec: 0, endSec: 4.9 }])
      assert.deepEqual(h.takes.get(String(out.takeId))?.meta.finalAvReview, review)
      assert.equal(review.blobSha, out.blobSha)
      assert.equal(review.takeId, out.takeId)
      assert.match(String(review.summary), /待复核/)

      const persistedTimeline = h.project.settings.workflowTimeline as WorkflowTimeline
      assert.ok(persistedTimeline.revisionId)
      assert.equal(review.revisionId, persistedTimeline.revisionId)
      assert.equal(persistedTimeline.clips[0]?.inSec, 0.6)
    } finally {
      await h.cleanup()
    }
  })
})
