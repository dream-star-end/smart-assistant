/** Per-gateway skill job budgets. Recovery starts only after the gateway is wired. */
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
