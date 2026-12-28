/** Per-gateway skill job budgets. Recovery starts only after the gateway is wired. */
import {
  type SkillHandlersHost,
  handleSkillsList,
  handleSkillItem,
  handleUserSkillsList,
  _handleUserSkillFiles,
  _handleUserSkillHistory,
  _handleUserSkillRestore,
  validateSkillAgentScopeInput,
  handleUserSkillItem,
  _handleSkillEvalsFile,
  _handleSkillEvalStart,
  _handleSkillEvalRunStatus,
  _handleSkillEvalGenStart,
  _handleSkillEvalGenStatus,
  _handleReleaseJobStatus,
  _runSkillEvalGen,
  _skillEvalTurn,
  _runSkillEval,
  _startSkillAutoRegression,
  _skillAutoRegressionTick,
  _collectSkillFeedbackScenarios,
  _handleSkillTrainStart,
  _handleSkillTrainList,
  _handleSkillTrainRun,
  _handleSkillTrainDrafts,
  _handleSkillTrainDraftItem,
  _handleSkillTrainComment,
  _handleSkillTrainMerge,
} from './skillHandlers.js'
import {
  type SkillTrainRunsHost,
  _collectGenSessionExcerpts,
  _trainingAgent,
  _ownedTrainRun,
  _onTrainEvent,
  _maybeAutoEvalTrainRun,
} from './skillTrainRuns.js'
import { SkillTrainJobStore } from './skillTrainJobs.js'
import { SkillEvalJobStore } from './skillEvalJobs.js'
import { SkillEvalGenJobStore } from './skillEvalGenJobs.js'

export const gatewaySkillJobs = {
  training: () => new SkillTrainJobStore({ maxConcurrent: 2 }),
  evaluation: () => new SkillEvalJobStore({ maxConcurrent: 1 }),
  generation: () => new SkillEvalGenJobStore({ maxConcurrent: 1 }),
  restore(training: SkillTrainJobStore, evaluation: SkillEvalJobStore, generation: SkillEvalGenJobStore) {
    // All three scans are independent; auto-regression must not wait on disk I/O.
    void training.loadAll(Date.now())
    void evaluation.loadAll(Date.now())
    void generation.loadAll(Date.now())
  },
}

export type SkillWorkOwner = SkillHandlersHost & SkillTrainRunsHost

/** A training run, its generated evaluations and the approved draft must all
 * belong to the same gateway. Bound handlers read its current stores, including
 * jobs restored from disk after startup, without capturing a job snapshot. */
export function bindSkillWork(owner: SkillWorkOwner) {
  return {
    recover() {
      gatewaySkillJobs.restore(owner.skillTrainJobs, owner.skillEvalJobs, owner.skillEvalGenJobs)
    },
    handleSkillsList: handleSkillsList.bind(owner),
    handleSkillItem: handleSkillItem.bind(owner),
    handleUserSkillsList: handleUserSkillsList.bind(owner),
    handleUserSkillFiles: _handleUserSkillFiles.bind(owner),
    handleUserSkillHistory: _handleUserSkillHistory.bind(owner),
    handleUserSkillRestore: _handleUserSkillRestore.bind(owner),
    validateSkillAgentScopeInput: validateSkillAgentScopeInput.bind(owner),
    handleUserSkillItem: handleUserSkillItem.bind(owner),
    handleSkillEvalsFile: _handleSkillEvalsFile.bind(owner),
    handleSkillEvalStart: _handleSkillEvalStart.bind(owner),
    handleSkillEvalRunStatus: _handleSkillEvalRunStatus.bind(owner),
    handleSkillEvalGenStart: _handleSkillEvalGenStart.bind(owner),
    handleSkillEvalGenStatus: _handleSkillEvalGenStatus.bind(owner),
    handleReleaseJobStatus: _handleReleaseJobStatus.bind(owner),
    runSkillEvalGen: _runSkillEvalGen.bind(owner),
    skillEvalTurn: _skillEvalTurn.bind(owner),
    runSkillEval: _runSkillEval.bind(owner),
    startSkillAutoRegression: _startSkillAutoRegression.bind(owner),
    skillAutoRegressionTick: _skillAutoRegressionTick.bind(owner),
    collectSkillFeedbackScenarios: _collectSkillFeedbackScenarios.bind(owner),
    handleSkillTrainStart: _handleSkillTrainStart.bind(owner),
    handleSkillTrainList: _handleSkillTrainList.bind(owner),
    handleSkillTrainRun: _handleSkillTrainRun.bind(owner),
    handleSkillTrainDrafts: _handleSkillTrainDrafts.bind(owner),
    handleSkillTrainDraftItem: _handleSkillTrainDraftItem.bind(owner),
    handleSkillTrainComment: _handleSkillTrainComment.bind(owner),
    handleSkillTrainMerge: _handleSkillTrainMerge.bind(owner),
    collectGenSessionExcerpts: _collectGenSessionExcerpts.bind(owner),
    trainingAgent: _trainingAgent.bind(owner),
    ownedTrainRun: _ownedTrainRun.bind(owner),
    onTrainEvent: _onTrainEvent.bind(owner),
    maybeAutoEvalTrainRun: _maybeAutoEvalTrainRun.bind(owner),
  }
}
