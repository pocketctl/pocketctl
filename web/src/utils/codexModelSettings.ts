export interface CodexModelOption {
  alias: string
  efforts: string[]
  defaultEffort: string
}

export interface CodexModelResult {
  kind?: string
  models?: { alias: string; supported_reasoning_efforts?: string[]; default_reasoning_effort?: string }[]
  options?: { arguments?: string }[]
  model?: string
  effort?: string
}

const isToken = (value: unknown): value is string => typeof value === 'string' && /^\S+$/.test(value)

export function codexModelOptions(result: CodexModelResult): CodexModelOption[] {
  if (result.kind !== 'choose') return []
  if (Array.isArray(result.models)) {
    return result.models.filter(model => isToken(model?.alias)).map(model => {
      const rawEfforts = model.supported_reasoning_efforts
      const efforts = Array.isArray(rawEfforts) ? [...new Set(rawEfforts.filter(isToken))] : []
      const reportedDefault = model.default_reasoning_effort || ''
      return { alias: model.alias, efforts, defaultEffort: efforts.includes(reportedDefault) ? reportedDefault : '' }
    })
  }
  // Earlier daemons return model and model/effort choices without a default.
  const options = new Map<string, CodexModelOption>()
  for (const choice of Array.isArray(result.options) ? result.options : []) {
    const match = /^(\S+)(?: (\S+))?$/.exec(choice?.arguments || '')
    if (!match) continue
    const [, alias, effort] = match
    const model: CodexModelOption = options.get(alias) || { alias, efforts: [], defaultEffort: '' }
    if (effort && !model.efforts.includes(effort)) model.efforts.push(effort)
    options.set(alias, model)
  }
  return [...options.values()]
}

export function codexEffortLabel(effort: string, t: (key: string) => string): string {
  if (effort === 'ultra') return 'Ultra'
  if (effort === 'max') return 'Max'
  return ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort) ? t('session.effort.' + effort) : effort
}


export function modelChangeSummary(change: { previousModel: string; model: string; previousEffort: string; effort: string }, label?: (effort: string) => string): string {
  const { previousModel, model, previousEffort, effort } = change
  const withEffort = (name: string, value: string) => value && label ? name + ' · ' + label(value) : name
  if (previousModel && previousModel !== model) return withEffort(previousModel, previousEffort) + ' → ' + withEffort(model, effort)
  if (previousEffort && effort && previousEffort !== effort) {
    return model + ' · ' + (label ? label(previousEffort) : previousEffort) + ' → ' + (label ? label(effort) : effort)
  }
  return withEffort(model, effort)
}
