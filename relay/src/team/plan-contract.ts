import {validCodeStep,type CodeStep} from './code-step.js'
import { boundedText, positiveRevision, stableDigest, validateReviewPolicy, type TaskReviewPolicy } from './delivery-contract.js'
import { TeamRepositoryError } from './repository.js'

export const PLAN_LIMITS = Object.freeze({ steps: 32, revisions: 100, bytes: 128 * 1024 })
export interface TaskPlanStep {
  code?: CodeStep
  step_id: string
  title: string
  instruction: string
  acceptance: string
  required: boolean
  depends_on: string[]
  review_policy: TaskReviewPolicy
}
export interface TaskPlanInput {
  request_id: string
  expected_revision: number // zero creates the first revision
  team_session_id: string
  context_version: number
  spec_revision: number
  steps: TaskPlanStep[]
}

function invalid(message: string): never { throw new TeamRepositoryError('invalid_request', message) }
function object(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) invalid('unexpected plan fields')
  return value as Record<string, unknown>
}

/** Returns a deterministic topological order. Edges always require acceptance;
 * optional means excluded from overall completion, not an optional input edge. */
export function validateTaskPlan(value: unknown): string[] {
  const plan = object(value, ['request_id', 'expected_revision', 'team_session_id', 'context_version', 'spec_revision', 'steps'])
  boundedText(plan.request_id, 'request_id', 128)
  boundedText(plan.team_session_id, 'team_session_id', 128)
  for (const name of ['expected_revision', 'context_version']) {
    if (!Number.isSafeInteger(plan[name]) || Number(plan[name]) < 0) invalid(`${name} must be a nonnegative integer`)
  }
  positiveRevision(plan.spec_revision)
  if (!Array.isArray(plan.steps) || !plan.steps.length || plan.steps.length > PLAN_LIMITS.steps) invalid('plan requires 1-32 steps')
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > PLAN_LIMITS.bytes) invalid('plan byte limit exceeded')
  const steps = new Map<string, TaskPlanStep>()
  for (const raw of plan.steps) {
    const s = object(raw, ['step_id', 'title', 'instruction', 'acceptance', 'required', 'depends_on', 'review_policy','code'])
    if (typeof s.step_id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(s.step_id) || steps.has(s.step_id)) invalid('step IDs must be unique safe identifiers')
    boundedText(s.title, 'step title', 120)
    boundedText(s.instruction, 'step instruction', 16000)
    boundedText(s.acceptance, 'step acceptance', 8000)
    if (typeof s.required !== 'boolean') invalid('required must be boolean')
    if (s.code !== undefined && !validCodeStep(s.code)) invalid('invalid code workspace or Git base')
    validateReviewPolicy(s.review_policy)
    if (s.code && s.code.kind !== 'develop' && (!Array.isArray(s.depends_on) || !s.depends_on.length || !s.review_policy.required_checks.length)) invalid('merge and verification steps require dependencies and named checks')
    if (!Array.isArray(s.depends_on) || s.depends_on.length > PLAN_LIMITS.steps || s.depends_on.some(id => typeof id !== 'string') || new Set(s.depends_on).size !== s.depends_on.length) invalid('dependencies must be unique step IDs')
    steps.set(s.step_id, raw as TaskPlanStep)
  }
  if (![...steps.values()].some(s => s.required)) invalid('at least one required step is needed')
  for (const step of steps.values()) for (const dependency of step.depends_on) {
    if (step.code && step.code.kind !== 'develop') {
      const parent=steps.get(dependency)?.code
      if (!parent || parent.repository !== step.code.repository || parent.base_sha !== step.code.base_sha) invalid('integration requires code inputs from the same repository and baseline')
      const kind = step.code.kind
      if (kind === 'verify' && (step.depends_on.length !== 1 || parent.kind !== 'merge')) invalid('verification requires one merge input')
      if (kind === 'staging' || kind === 'production') {
        const compatible = kind === 'production' ? parent.kind === 'staging' : ['develop', 'merge'].includes(parent.kind)
        if (!compatible || step.depends_on.length !== 1) invalid(kind === 'production' ? '生产发布必须依赖一个测试部署步骤' : '测试部署必须依赖一个开发或合并步骤')
        if (!step.review_policy.required_checks.includes('deploy.' + kind)) invalid('部署步骤缺少必需检查 deploy.' + kind)
      }
    }
    if (!steps.has(dependency) || dependency === step.step_id) invalid('dependency must refer to another step in this task plan')
  }
  const pending = new Set(steps.keys()), order: string[] = []
  while (pending.size) {
    const ready = [...pending].filter(id => steps.get(id)!.depends_on.every(parent => !pending.has(parent))).sort()
    if (!ready.length) invalid('plan contains a dependency cycle')
    for (const id of ready) { pending.delete(id); order.push(id) }
  }
  return order
}

export function stepDigest(step: TaskPlanStep): string {
  return stableDigest({ ...step, depends_on: step.code ? step.depends_on : [...step.depends_on].sort(),
    review_policy: { ...step.review_policy, required_checks: [...step.review_policy.required_checks].sort() } })
}

/** Every reserved attempt already has frozen input. A failed/unknown attempt
 * counts as started too; its definition must survive subsequent plan edits. */
export function requireUnchangedStartedSteps(steps: TaskPlanStep[], started: { step_id: string; definition: TaskPlanStep }[]): void {
  const next = new Map(steps.map(step => [step.step_id, stepDigest(step)]))
  for (const step of started) {
    if (next.get(step.step_id) !== stepDigest(step.definition)) throw new TeamRepositoryError('invalid_state', 'a started step cannot be changed or removed')
  }
}
