// These are mutually exclusive outcomes for the sampled turn. An explicit
// negative outcome accounts for processing without certifying source coverage.
export const TURN_OUTCOMES = ['trusted_complete','policy_skipped','provenance_unknown',
  'input_gap','external_result_unconfirmed','compile_failed','shadow_processed','unfinished'] as const
type TurnOutcome = typeof TURN_OUTCOMES[number]
type Counts = Record<TurnOutcome | 'turns' | 'overdue_unfinished',number>
export type TurnAccountability = Counts & {counts_capped:boolean}

export const processingOutcomeSql = `CASE
  WHEN compile_status='input_gap' THEN 'input_gap'
  WHEN compile_status='failed' THEN 'compile_failed'
  WHEN compile_status='not_admitted' AND compile_reason='operational_turn' THEN 'policy_skipped'
  WHEN compile_status='not_admitted' AND compile_reason IS DISTINCT FROM disposition THEN 'unfinished'
  WHEN current_episode AND (compile_status IS NULL OR compile_status IN ('published','not_admitted')) THEN CASE
    WHEN external_unknown THEN 'external_result_unconfirmed'
    WHEN current_processing AND disposition='provenance_unknown' THEN 'provenance_unknown'
    WHEN current_processing AND disposition='skipped_policy' AND complete THEN 'policy_skipped'
    WHEN current_processing AND input_provenance='trusted' AND complete THEN 'trusted_complete'
    WHEN current_processing AND i.effective_mode='shadow' AND disposition IN ('concluded','no_durable_conclusion') THEN 'shadow_processed'
    ELSE 'unfinished' END
  ELSE 'unfinished' END`

export const PROCESSING_DEADLINE_SECONDS=600
export const RECENT_WINDOW_SECONDS=3600
export function accountabilityCountsSql(recent:boolean) {
 const rank=recent?'recent_n':'n'
 const count=(where:string)=>`count(*) FILTER(WHERE ${rank}<=1000${where})`
 return `jsonb_build_object('turns',${count('')},
   ${TURN_OUTCOMES.map(key=>`'${key}',${count(` AND outcome='${key}'`)}`).join(',')},
   'overdue_unfinished',${count(` AND outcome='unfinished' AND received_at<statement_timestamp()-interval '${PROCESSING_DEADLINE_SECONDS} seconds'`)},
   'counts_capped',COALESCE(bool_or(${rank}>1000),false))`
}
export function sumAccountability(rows:TurnAccountability[],installationsCapped:boolean):TurnAccountability {
 const sum=(key:keyof Counts)=>rows.reduce((count,row)=>count+row[key],0)
 return {turns:sum('turns'),trusted_complete:sum('trusted_complete'),policy_skipped:sum('policy_skipped'),
  provenance_unknown:sum('provenance_unknown'),input_gap:sum('input_gap'),external_result_unconfirmed:sum('external_result_unconfirmed'),
  compile_failed:sum('compile_failed'),shadow_processed:sum('shadow_processed'),unfinished:sum('unfinished'),overdue_unfinished:sum('overdue_unfinished'),
  counts_capped:installationsCapped||rows.some(row=>row.counts_capped)}
}
