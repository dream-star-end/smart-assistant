import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as observationStore from '../observationStore.js'
import { readObservations } from '../observationStore.js'
import {
  hasToolHookObservationsForTurn,
  pruneEmittedTurns,
  recordToolComplete,
  recordToolError,
  recordToolStart,
  recordUserCorrection,
  resetToolHookBookkeeping,
  resetToolHookDepsCache,
  runToolCallWithSkillLearningHooks,
} from '../toolEventObserver.js'

// Load the same optional dependencies as _getDeps before timing individual calls.
// Import failures should fail module setup, not be swallowed by the fail-soft wrapper.
await import('../runtimeObserver.js')
await import('../featureCheck.js')
const projectContext = await import('../projectContext.js')

let previousHome: string | undefined
let previousFlag: string | undefined
let rootDir: string

beforeEach(() => {
  previousHome = process.env.CLAUDE_SKILL_LEARNING_HOME
  previousFlag = process.env.SKILL_LEARNING_ENABLED
  rootDir = mkdtempSync(join(tmpdir(), 'skill-learning-tool-hook-'))
  resetToolHookBookkeeping()
  process.env.CLAUDE_SKILL_LEARNING_HOME = rootDir
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.CLAUDE_SKILL_LEARNING_HOME
  else process.env.CLAUDE_SKILL_LEARNING_HOME = previousHome
  if (previousFlag === undefined) delete process.env.SKILL_LEARNING_ENABLED
  else process.env.SKILL_LEARNING_ENABLED = previousFlag
  rmSync(rootDir, { recursive: true, force: true })
})

function ctx() {
  return {
    sessionId: 'tool-hook-session',
    turn: 1,
    projectId: 'p1',
    projectName: 'project',
    cwd: rootDir,
    project: {
      projectId: 'p1',
      projectName: 'project',
      cwd: rootDir,
      scope: 'project' as const,
      source: 'global' as const,
      storageDir: join(rootDir, 'projects', 'p1'),
    },
  }
}

describe('toolEventObserver', () => {
  test('records tool_start with tool-hook source', async () => {
    await recordToolStart(ctx(), 'Grep', { pattern: 'foo' })
    const observations = await readObservations({
      rootDir,
      project: ctx().project,
    })
    expect(observations).toHaveLength(1)
    expect(observations[0]?.event).toBe('tool_start')
    expect(observations[0]?.source).toBe('tool-hook')
    expect(observations[0]?.toolName).toBe('Grep')
  })

  test('records tool_complete with success outcome', async () => {
    await recordToolComplete(ctx(), 'Edit', 'ok', 'success')
    const observations = await readObservations({
      rootDir,
      project: ctx().project,
    })
    expect(observations[0]?.event).toBe('tool_complete')
    expect(observations[0]?.outcome).toBe('success')
  })

  test('records tool_error as tool_complete with failure outcome', async () => {
    await recordToolError(ctx(), 'Bash', new Error('boom'))
    const observations = await readObservations({
      rootDir,
      project: ctx().project,
    })
    expect(observations[0]?.outcome).toBe('failure')
  })

  test('records user correction message', async () => {
    await recordUserCorrection(ctx(), '不要 mock，用 testing-library')
    const observations = await readObservations({
      rootDir,
      project: ctx().project,
    })
    expect(observations[0]?.event).toBe('user_message')
    expect(observations[0]?.messageText).toContain('testing-library')
  })

  test('tracks which session+turn has tool-hook observations', async () => {
    expect(hasToolHookObservationsForTurn('tool-hook-session', 1)).toBe(false)
    await recordToolStart(ctx(), 'Grep')
    expect(hasToolHookObservationsForTurn('tool-hook-session', 1)).toBe(true)
    expect(hasToolHookObservationsForTurn('tool-hook-session', 2)).toBe(false)
  })

  // H11: emittedTurns bounded memory tests
  describe('pruneEmittedTurns', () => {
    test('prunes Set entries exceeding SET_MAX keeping most recent', async () => {
      const sessionId = 'big-session'
      // Fill 501 turns (threshold is 500)
      for (let i = 1; i <= 501; i++) {
        await recordToolStart({ ...ctx(), sessionId, turn: i }, 'Grep')
      }
      // After pruning the Set should not exceed KEEP limit (250)
      expect(hasToolHookObservationsForTurn(sessionId, 1)).toBe(false) // oldest pruned
      expect(hasToolHookObservationsForTurn(sessionId, 501)).toBe(true) // newest kept
      expect(hasToolHookObservationsForTurn(sessionId, 252)).toBe(true) // within keep window
    })

    test('prunes Map entries exceeding MAP_MAX keeping most recent insertions', async () => {
      // Insert 51 distinct sessions (threshold is 50)
      for (let i = 0; i < 51; i++) {
        await recordToolStart(
          { ...ctx(), sessionId: `session-${i}`, turn: 1 },
          'Grep',
        )
      }
      // Oldest sessions should have been pruned from the Map
      expect(hasToolHookObservationsForTurn('session-0', 1)).toBe(false)
      // Most recent sessions should still be present
      expect(hasToolHookObservationsForTurn('session-50', 1)).toBe(true)
    })

    test('pruneEmittedTurns is idempotent when within limits', async () => {
      await recordToolStart(ctx(), 'Grep')
      pruneEmittedTurns()
      pruneEmittedTurns()
      // Should not affect tracked turns within limits
      expect(hasToolHookObservationsForTurn('tool-hook-session', 1)).toBe(true)
    })
  })

  // H10: fire-and-forget / flag-off tests
  describe('runToolCallWithSkillLearningHooks', () => {
    afterEach(() => {
      resetToolHookDepsCache()
    })

    test('invoke completes before recordToolStart promise resolves (fire-and-forget)', async () => {
      process.env.SKILL_LEARNING_ENABLED = '1'
      resetToolHookDepsCache()

      const completionOrder: string[] = []
      let resolveStart!: () => void
      // A slow recordToolStart: promise that resolves only when we let it
      const slowStartPromise = new Promise<void>(res => {
        resolveStart = res
      })

      // Keep the resolver from writing project metadata to the real config directory.
      const project = spyOn(projectContext, 'resolveProjectContext').mockReturnValue(ctx().project)
      const append = spyOn(observationStore, 'appendObservation').mockImplementation(async observation => {
        completionOrder.push(observation.event)
        if (observation.event === 'tool_start') {
          await slowStartPromise
          completionOrder.push('start persisted')
        }
        return observation
      })
      try {
        const result = await runToolCallWithSkillLearningHooks(
          'TestTool',
          {},
          { sessionId: 'test-ff-session', turn: 99 },
          async () => {
            completionOrder.push('invoke')
            return { data: 'done' }
          },
        )
        expect(result).toEqual({ data: 'done' })
        expect(completionOrder).toEqual(['tool_start', 'invoke', 'tool_complete'])
      } finally {
        resolveStart()
        append.mockRestore()
        project.mockRestore()
      }
      await slowStartPromise
      expect(completionOrder.at(-1)).toBe('start persisted')
    })

    test('flag off: wrapper skips observation entirely and returns invoke result', async () => {
      process.env.SKILL_LEARNING_ENABLED = '0'
      resetToolHookDepsCache()

      let invokeCalled = false
      const result = await runToolCallWithSkillLearningHooks(
        'TestTool',
        {},
        {},
        async () => {
          invokeCalled = true
          return { data: 42 }
        },
      )
      expect(invokeCalled).toBe(true)
      expect(result).toEqual({ data: 42 })
      // No observations should have been written
      const obs = await readObservations({ rootDir, project: ctx().project })
      expect(obs).toHaveLength(0)
    })
  })
})
