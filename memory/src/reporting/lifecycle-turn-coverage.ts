import {allLifecycleCandidatesSettled} from '../curation/task-repository.js'
import {RECENT_WINDOW_SECONDS} from './lifecycle-accountability.js'
import {LIFECYCLE_SOURCE_POLICY} from '../episodes/source-admission.js'

// Use only the newest top-level run for this exact intake and policy. Historical
// failures remain observable in call accounting after a newer run supersedes them.
function currentIntakeRun(bundle: string, digest: string) {
 return `SELECT r.state,r.reconciliation_code,r.started_at FROM memory_curation_runs r
   WHERE r.installation_id=i.installation_id AND r.bundle_id=${bundle}.bundle_id
     AND r.bundle_revision=${bundle}.revision AND r.source_digest=${digest}
     AND r.policy_revision=i.policy_revision AND r.mode=i.effective_mode
     AND r.authorization_epoch=i.authorization_epoch AND r.parent_run_id IS NULL
   ORDER BY r.started_at DESC,r.run_id DESC LIMIT 1`
}
// A provenance_unknown receipt can be written before child decisions settle.
// Only the actual terminal work counts when some source members were admitted.
function receiptSettled(bundleState:string,disposition:string) {
 return `CASE WHEN ${disposition}='provenance_unknown' THEN ${bundleState}='completed'
    ELSE ${bundleState} IN ('completed','skipped_unresolved') END
    AND (i.effective_mode='shadow' OR ${allLifecycleCandidatesSettled('b')})`
}
function externalResultUnknown(bundle:string,run:string) {
 return `${bundle}.body_state='present' AND ${bundle}.state='failed' AND ${bundle}.reason_code='external_result_unconfirmed'
  AND ${run}.state<>'completed' AND (${run}.state='provider_result_unknown' OR ${run}.reconciliation_code='external_result_unconfirmed')`
}
// For generations written during the transition, an unnumbered legacy episode
// can be bound to the current receipt by its exact input digest. An explicit
// stale generation or contradictory digest always wins over a turn-ID match.
const currentEpisode=`(t.turn_id IS NULL OR
  (e.dialogue_generation=t.requested_generation AND r.status IS NULL) OR
  ((e.dialogue_generation IS NULL OR e.dialogue_generation=t.requested_generation)
   AND r.status IN ('published','not_admitted') AND r.input_digest=encode(e.source_digest,'hex')))`

const recentStart=`statement_timestamp()-interval '${RECENT_WINDOW_SECONDS} seconds'`

// Projected updated_at is both the policy ordering and the receipt time. The
// first 1001 rows therefore include every recent turn up to its own sentinel.
// Projected turns predate the native episode/intake binding. Their historical
// receipt coverage remains available with an explicitly different basis.
export const projectedTurnCoverage = `
 SELECT sample.n,CASE WHEN sample.updated_at>=${recentStart} THEN sample.n END AS recent_n,sample.updated_at AS received_at,NULL::text AS compile_status,NULL::text AS compile_reason,false AS operational,
  true AS current_episode,r.created_at>=current_run.started_at AND current_run.state='completed'
    AND ${receiptSettled('b.state','r.disposition')} AS current_processing,
  ${externalResultUnknown('b','current_run')} AS external_unknown,
  r.disposition,r.complete AND b.state IN('completed','skipped_unresolved') AS complete,
  CASE WHEN r.disposition='provenance_unknown' THEN 'unknown' WHEN r.allowed_count>0 THEN 'trusted'
   WHEN r.disposition='skipped_policy' THEN 'skipped_policy' END AS input_provenance,
  r.allowed_count>0 AS has_trusted_input,r.allowed_count>0 AND r.excluded_count>0 AS partially_trusted,
  b.state='blocked' AS blocked,history.disposition AS recorded_projection_disposition,history.complete AS recorded_projection_complete
 FROM (SELECT turn_id,session_id,updated_at,row_number() OVER(ORDER BY updated_at DESC,turn_id) AS n
  FROM source_turns WHERE installation_id=i.installation_id AND i.active
   AND state IN('completed','interrupted','failed','abandoned') AND updated_at>=i.observation_window_start
  ORDER BY updated_at DESC,turn_id LIMIT 1001) sample
 LEFT JOIN LATERAL (SELECT installation_id,bundle_id,revision,source_digest,state,body_state,reason_code FROM memory_task_bundles b
  WHERE b.installation_id=i.installation_id AND b.session_id=sample.session_id AND b.task_key='source:'||sample.turn_id
   AND b.bundle_kind='intake' AND b.updated_at>=sample.updated_at LIMIT 1) b ON true
 LEFT JOIN LATERAL (${currentIntakeRun('b','b.source_digest')}) current_run ON true
 LEFT JOIN LATERAL (SELECT disposition,complete,allowed_count,excluded_count,created_at FROM memory_source_processing_receipts r
  WHERE r.installation_id=i.installation_id AND r.turn_id=sample.turn_id AND r.session_id=sample.session_id
   AND r.source_digest=b.source_digest AND r.policy_version='${LIFECYCLE_SOURCE_POLICY}' AND r.created_at>=sample.updated_at
   AND (SELECT true FROM memory_curation_runs run WHERE run.installation_id=i.installation_id
    AND run.bundle_id=b.bundle_id AND run.bundle_revision=b.revision AND run.source_digest=b.source_digest
    AND run.policy_revision=i.policy_revision AND run.mode=i.effective_mode AND r.created_at>=run.started_at
    AND run.state='completed' LIMIT 1)
  LIMIT 1) r ON true
 LEFT JOIN LATERAL (SELECT disposition,complete FROM memory_source_processing_receipts r
  WHERE r.installation_id=i.installation_id AND r.turn_id=sample.turn_id AND r.session_id=sample.session_id
  ORDER BY created_at DESC,source_digest,policy_version LIMIT 1) history ON true`

const readyEpisode=`e.compiler_version='relay-turn-v1' AND e.terminal_at IS NOT NULL AND e.state='ready'`
const usableEpisode=`(t.turn_id IS NULL OR e.dialogue_generation=t.requested_generation
 OR r.status IN ('published','not_admitted') AND r.reason IS DISTINCT FROM 'operational_turn')`
const compileReceiptJoin=`LEFT JOIN memory_dialogue_compile_receipts r
 ON r.installation_id=t.installation_id AND r.session_id=t.session_id
 AND r.turn_id=t.turn_id AND r.generation=t.requested_generation`
const requestedEpisodeJoin=`LEFT JOIN work_episodes e
 ON e.installation_id=t.installation_id AND e.session_id=t.session_id AND e.turn_id=t.turn_id
 AND ${readyEpisode} AND ${usableEpisode}`

// Policy coverage uses compilation time for a ready episode and request time
// for a still-unpublished turn. Recent processing uses request time whenever
// it exists. Recompiling a month-old request must neither make it recent nor
// hide an actual recent request behind a busy hour of recompilations.
export const nativeTurnCoverage = `
 WITH policy_keys AS (
  (SELECT e.turn_id,e.session_id,e.compiled_at AS sampled_at
   FROM work_episodes e LEFT JOIN memory_dialogue_turns t USING(installation_id,session_id,turn_id)
   ${compileReceiptJoin}
   WHERE e.installation_id=i.installation_id AND i.active AND ${readyEpisode}
    AND e.compiled_at>=i.observation_window_start AND ${usableEpisode}
   ORDER BY e.compiled_at DESC,e.turn_id,e.session_id LIMIT 1001)
  UNION ALL
  (SELECT t.turn_id,t.session_id,t.requested_at FROM memory_dialogue_turns t
   ${compileReceiptJoin} ${requestedEpisodeJoin}
   WHERE t.installation_id=i.installation_id AND i.active AND t.requested_at>=i.observation_window_start
    AND (e.episode_id IS NULL OR e.compiled_at<i.observation_window_start)
   ORDER BY t.requested_at DESC,t.turn_id,t.session_id LIMIT 1001)
 ), policy_sample AS (
  SELECT turn_id,session_id,row_number() OVER(ORDER BY sampled_at DESC,turn_id,session_id) AS n
  FROM policy_keys ORDER BY sampled_at DESC,turn_id,session_id LIMIT 1001
 ), recent_keys AS (
  (SELECT t.turn_id,t.session_id,t.requested_at AS received_at FROM memory_dialogue_turns t
   ${compileReceiptJoin} ${requestedEpisodeJoin}
   WHERE t.installation_id=i.installation_id AND i.active AND t.requested_at>=${recentStart}
    AND (e.compiled_at>=i.observation_window_start OR t.requested_at>=i.observation_window_start
     AND (e.episode_id IS NULL OR e.compiled_at<i.observation_window_start))
   ORDER BY t.requested_at DESC,t.turn_id,t.session_id LIMIT 1001)
  UNION ALL
  (SELECT e.turn_id,e.session_id,e.compiled_at FROM work_episodes e
   WHERE e.installation_id=i.installation_id AND i.active AND ${readyEpisode}
    AND e.compiled_at>=GREATEST(i.observation_window_start,${recentStart})
    AND NOT EXISTS (SELECT 1 FROM memory_dialogue_turns t
     WHERE (t.installation_id,t.session_id,t.turn_id)=(e.installation_id,e.session_id,e.turn_id))
   ORDER BY e.compiled_at DESC,e.turn_id,e.session_id LIMIT 1001)
 ), recent_sample AS (
  SELECT turn_id,session_id,row_number() OVER(ORDER BY received_at DESC,turn_id,session_id) AS recent_n
  FROM recent_keys ORDER BY received_at DESC,turn_id,session_id LIMIT 1001
 ), keys AS MATERIALIZED (
  SELECT turn_id,session_id,n,recent_n FROM policy_sample FULL JOIN recent_sample USING(turn_id,session_id)
 ), sample AS (
  SELECT k.*,e.source_digest AS episode_digest,e.event_count,
   CASE WHEN e.compiled_at>=i.observation_window_start THEN e.compiled_at ELSE t.requested_at END AS compiled_at,
   e.dialogue_completion AS marker,e.evidence_manifest->'lifecycle_admission' AS admission,e.episode_id IS NOT NULL AS compiled,
   CASE WHEN e.compiled_at>=i.observation_window_start THEN false
    ELSE r.status='not_admitted' AND r.reason='operational_turn' END AS operational,
   COALESCE(t.requested_at,e.compiled_at) AS received_at,r.status AS compile_status,r.reason AS compile_reason,
   ${currentEpisode} AS current_episode
  FROM keys k LEFT JOIN memory_dialogue_turns t ON t.installation_id=i.installation_id AND t.session_id=k.session_id AND t.turn_id=k.turn_id
  ${compileReceiptJoin}
  LEFT JOIN work_episodes e ON e.installation_id=i.installation_id AND e.session_id=k.session_id AND e.turn_id=k.turn_id
   AND ${readyEpisode} AND ${usableEpisode}
 ), counts AS (
  SELECT s.*,
   CASE WHEN jsonb_typeof(admission->'allowed_count')='number' AND admission->>'allowed_count' ~ '^(0|[1-9][0-9]{0,8})$'
    THEN (admission->>'allowed_count')::int END AS allowed,
   CASE WHEN jsonb_typeof(admission->'excluded_count')='number' AND admission->>'excluded_count' ~ '^(0|[1-9][0-9]{0,8})$'
    THEN (admission->>'excluded_count')::int END AS excluded
  FROM sample s
 ), intake AS (
  SELECT i.installation_id,s.*,b.bundle_id,b.revision,b.state,b.body_state,b.reason_code,b.updated_at AS intake_updated_at,b.source_digest AS intake_digest,
   CASE WHEN jsonb_typeof(b.dialogue_members)='array' THEN jsonb_array_length(b.dialogue_members) END AS admitted_count,
   octet_length(s.episode_digest)=32 AND s.admission @> jsonb_build_object('episode_digest',encode(s.episode_digest,'hex'),'source_policy','${LIFECYCLE_SOURCE_POLICY}'::text)
   AND jsonb_typeof(s.admission->'digest')='string' AND s.admission->>'digest' ~ '^[a-f0-9]{64}$'
   AND s.allowed+s.excluded=s.event_count AND s.event_count>0
   AND CASE s.admission->>'provenance' WHEN 'trusted' THEN s.allowed>0 WHEN 'unknown' THEN s.excluded>0
    WHEN 'skipped_policy' THEN s.allowed=0 ELSE false END AS attested
  FROM counts s LEFT JOIN LATERAL (SELECT bundle_id,revision,state,body_state,reason_code,updated_at,source_digest,dialogue_members
   FROM memory_task_bundles b WHERE b.installation_id=i.installation_id AND b.session_id=s.session_id
    AND s.compiled AND b.task_key='dialogue:'||s.turn_id AND b.bundle_kind='intake' LIMIT 1) b ON true
 ), authority AS MATERIALIZED (
  -- Legacy intakes attest admitted members. A newly compiled episode can
  -- supersede them; a present but invalid modern attestation never falls back.
  SELECT t.*,CASE WHEN attested THEN decode(admission->>'digest','hex')
   WHEN admission IS NULL AND intake_updated_at>=compiled_at THEN intake_digest END AS digest
  FROM intake t
 ), markers AS MATERIALIZED (
  -- Successful native reclamation deletes both the intake and its receipt.
  -- The legacy producer retained the marker on the episode and cleared it
  -- atomically whenever it replaced the corresponding Relay inventory.
  SELECT a.*,marker @> jsonb_build_object('policy',i.policy_revision)
   AND COALESCE(marker->'source_policy','"memory-source-admission-v1"'::jsonb)=to_jsonb('${LIFECYCLE_SOURCE_POLICY}'::text)
   AND jsonb_typeof(marker->'digest')='string' AND marker->>'digest' ~ '^[a-f0-9]{64}$'
   AND (NOT marker ? 'disposition' OR marker->>'disposition' IN('skipped_policy','provenance_unknown'))
   AND (marker->>'digest'=encode(digest,'hex') OR (bundle_id IS NULL AND admission IS NULL))
   AND (admission IS NULL OR attested AND CASE admission->>'provenance'
    WHEN 'unknown' THEN marker->>'disposition'='provenance_unknown'
    WHEN 'skipped_policy' THEN marker->>'disposition'='skipped_policy'
    WHEN 'trusted' THEN NOT marker ? 'disposition' END)
   AND (bundle_id IS NULL OR intake_digest=digest AND state IN('completed','skipped_unresolved')
     OR attested AND marker ? 'disposition') AS current_marker
  FROM authority a
 ), receipts AS (
  SELECT b.*,r.disposition AS recorded,r.complete AS recorded_complete,
   ${externalResultUnknown('b','current_run')} AS external_unknown,
   CASE WHEN r.disposition IS NOT NULL AND r.created_at>=current_run.started_at AND current_run.state='completed'
    THEN ${receiptSettled('b.state','r.disposition')} ELSE false END AS settled_receipt,
   CASE WHEN b.current_marker AND b.bundle_id IS NOT NULL AND NOT b.marker ? 'disposition'
     THEN current_run.state='completed' AND (i.effective_mode='shadow' OR ${allLifecycleCandidatesSettled('b')}) END AS settled_marker_run
  FROM markers b LEFT JOIN LATERAL (${currentIntakeRun('b','b.digest')}) current_run
   ON b.intake_digest=b.digest AND b.current_episode
  LEFT JOIN LATERAL (SELECT disposition,complete,created_at FROM memory_source_processing_receipts r WHERE r.installation_id=i.installation_id
   AND r.session_id=b.session_id AND r.turn_id=b.turn_id AND r.source_digest=b.digest
   AND r.policy_version='${LIFECYCLE_SOURCE_POLICY}' AND r.created_at>=i.observation_window_start
   AND b.intake_digest=b.digest AND (SELECT true FROM memory_curation_runs run
    WHERE run.installation_id=i.installation_id AND run.bundle_id=b.bundle_id AND run.bundle_revision=b.revision
     AND run.source_digest=b.digest AND run.policy_revision=i.policy_revision AND run.mode=i.effective_mode AND r.created_at>=run.started_at
     AND run.state='completed' LIMIT 1) LIMIT 1) r ON true
 )
 SELECT n,recent_n,received_at,compile_status,compile_reason,operational,current_episode,
  CASE WHEN recorded IS NOT NULL THEN settled_receipt
   WHEN current_marker THEN
     (NOT marker ? 'disposition' OR admission IS NULL OR allowed=0)
     AND (bundle_id IS NULL OR marker ? 'disposition' OR settled_marker_run) END AS current_processing,
  external_unknown,
  CASE WHEN operational THEN 'skipped_policy' WHEN recorded IS NOT NULL THEN recorded
   WHEN current_marker THEN COALESCE(marker->>'disposition','concluded') END AS disposition,
  CASE WHEN operational THEN true WHEN recorded IS NOT NULL THEN recorded_complete AND state IN('completed','skipped_unresolved')
    AND (admission IS NULL OR admission->>'provenance'<>'unknown')
   WHEN current_marker THEN marker->>'disposition' IS DISTINCT FROM 'provenance_unknown' END AS complete,
  CASE WHEN operational THEN 'skipped_policy' WHEN attested THEN admission->>'provenance' WHEN admission IS NULL THEN CASE
   WHEN current_marker AND marker->>'disposition'='provenance_unknown' OR recorded='provenance_unknown' THEN 'unknown'
   WHEN current_marker AND marker->>'disposition'='skipped_policy' THEN 'skipped_policy'
   WHEN current_marker OR recorded IN('concluded','no_durable_conclusion')
     OR digest IS NOT NULL AND admitted_count=event_count AND event_count>0 THEN 'trusted'
   END END AS input_provenance,
  CASE WHEN attested THEN allowed>0 WHEN admission IS NULL THEN
   digest IS NOT NULL AND admitted_count>0 OR current_marker AND NOT marker ? 'disposition' END AS has_trusted_input,
  CASE WHEN attested THEN allowed>0 AND excluded>0 WHEN admission IS NULL THEN
   digest IS NOT NULL AND admitted_count>0 AND admitted_count<event_count END AS partially_trusted,
  state='blocked' AND intake_digest=digest AS blocked,NULL::text AS recorded_projection_disposition,false AS recorded_projection_complete
 FROM receipts`
