export type TeamRunDecision =
  | { action: 'call_agent'; context_version: number; target_offer_id: string; instruction: string }
  | { action: 'request_input'; context_version: number; question: string }
  | { action: 'complete'; context_version: number; summary: string; result?:{conclusion:string;todo:string[];disagreements:string[];reason:string} }

export class TeamRunDecisionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TeamRunDecisionError'
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function parseJsonObject(content: string): Record<string, unknown> {
  const trimmed = content.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  const candidate = fenced?.[1] ?? trimmed
  try {
    const parsed = object(JSON.parse(candidate))
    if (!parsed) throw new Error('not an object')
    return parsed
  } catch {
    throw new TeamRunDecisionError('coordinator response must be one JSON object')
  }
}

function exactKeys(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new TeamRunDecisionError('coordinator decision contains unsupported fields')
  }
}

function boundedText(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maximum) {
    throw new TeamRunDecisionError(`${field} is invalid`)
  }
  return value.trim()
}

export function parseTeamRunDecision(content: string, input: {
  contextVersion: number
  allowedOfferIds: ReadonlySet<string>
}): TeamRunDecision {
  const value = parseJsonObject(content)
  if (!Number.isSafeInteger(value.context_version) || Number(value.context_version) !== input.contextVersion) {
    throw new TeamRunDecisionError('coordinator decision context version is stale')
  }
  if (value.action === 'call_agent') {
    exactKeys(value, ['action', 'context_version', 'target_offer_id', 'instruction'])
    const targetOfferId = boundedText(value.target_offer_id, 'target_offer_id', 160)
    if (!input.allowedOfferIds.has(targetOfferId)) throw new TeamRunDecisionError('coordinator selected an unavailable Agent')
    return {
      action: 'call_agent', context_version: input.contextVersion, target_offer_id: targetOfferId,
      instruction: boundedText(value.instruction, 'instruction', 16_000),
    }
  }
  if (value.action === 'request_input') {
    exactKeys(value, ['action', 'context_version', 'question'])
    return { action: 'request_input', context_version: input.contextVersion, question: boundedText(value.question, 'question', 4_000) }
  }
  if (value.action === 'complete') {
    exactKeys(value, value.schema_version===2 ? ['schema_version','action','context_version','summary','todo','disagreements'] : ['action','context_version','summary'])
    const summary=boundedText(value.summary,'summary',16000)
    if(value.schema_version===2){
      const parseList=(v:unknown)=>{if(!Array.isArray(v)||v.length>50||!v.every(x=>typeof x==='string'&&x.length<=4000))throw new TeamRunDecisionError('invalid structured result');return v as string[]}
      return {action:'complete',context_version:input.contextVersion,summary,result:{conclusion:summary,todo:parseList(value.todo),disagreements:parseList(value.disagreements),reason:'coordinator_completed'}}
    }
    return {action:'complete',context_version:input.contextVersion,summary}
  }
  throw new TeamRunDecisionError('coordinator decision action is invalid')
}

export function coordinatorPrompt(input: {
  contextVersion: number
  allowedOfferIds: string[]
  callsRemaining: number
  mode?:import('./types.js').TeamRunMode
  roundsRemaining?:number
  observation?: string
}): string {
  return [
    'You are the coordinator for a bounded PocketCtl Team collaboration run.',
    'Return exactly one JSON object. Never approve tools, invent users, routes, or Agent IDs.',
    `Frozen context_version: ${input.contextVersion}. Calls remaining after this call: ${input.callsRemaining}.`,
    `Allowed target_offer_id values: ${input.allowedOfferIds.join(', ') || '(none)'}.`,
    ...(input.mode ? [`Mode: ${input.mode}. Rounds remaining: ${input.roundsRemaining}. Read-only modes cannot write or execute tools with side effects.`, 'Workers must report new verifiable artifacts and conclusions as JSON arrays named artifacts and conclusions. A repeated instruction without new evidence is no progress.','For completion use schema_version:2 with summary, todo:[], disagreements:[] alongside action and context_version.'] : []),
    'Allowed forms:',
    `{"action":"call_agent","context_version":${input.contextVersion},"target_offer_id":"...","instruction":"..."}`,
    `{"action":"request_input","context_version":${input.contextVersion},"question":"..."}`,
    `{"action":"complete","context_version":${input.contextVersion},"summary":"..."}`,
    input.observation ? `New observation:\n${input.observation}` : 'Choose the next safe action from the shared Context and event history.',
  ].join('\n')
}

// Sent directly to workers only in Runs pinned to progress v2.
export const workerProgressPrompt = [
  'Return one JSON object with artifacts and conclusions arrays. Use stable target and target_version IDs.',
  'For checks provide check_id, the complete checks array of stable IDs, failed (a subset), result ("pass" or "fail") and optional error_code.',
  'Reuse the same check_id for the same check across rounds. Never include an attempt number, timestamp or call ID. Identify distinct checks in the checks array.',
  'For other findings provide artifact_id or diagnosis_id and evidence_ref (sha256:<64 hex> or git:<40 hex>).',
  'IDs use letters, digits, _, ., :, @, + or - (max 128 characters). Never invent evidence. Use empty arrays if none.',
].join(' ')
