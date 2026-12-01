import {lockDialogueInput, type DialogueGeneration} from './dialogue-generation.js'
import { createHash } from 'node:crypto'
import type pg from 'pg'
import {
  canonicalPayloadHash,
  parseMemorySourceProvenance,
  canonicalJsonString,
  type SourceScope,
  type SourceVersion,
} from '@pocketctl/session-source'
import { createObservedSourceReader } from '../sources/observed-reader.js'
import { sourcePoolContext } from '../sources/pool-context.js'
import type { PreparedEvent } from '../sources/prepared-sources.js'
import { JobDeferredError } from '../jobs/types.js'

import { admitLifecycleSources } from './source-admission.js'
import { isOperationalDialogueText } from './dialogue-operation.js'

type Db = Pick<pg.Pool, 'query'>
type Header = Record<string, unknown>
export type Member = {
  id: string
  kind: string
  at: Date
  hash: string
  header: Header
  proof: Header | null
}
type Context = { scope: SourceScope; root: string; version: SourceVersion }
export type DialogueRef = {
  kind: 'relay_turn_v1'
  session: string
  turn: string
  members: string
  event: string
  eventHash: string
  stream?: string
  textSha256?: string
  partCount?: number
  representations?: {event: string; eventHash: string}[]
}
export class DialogueReadDisposition extends Error {
  inputDigest?:string
  assertCurrent?: (db: Db) => Promise<void>
  constructor(readonly reason: string) {
    super(reason)
  }
}
export interface DialogueGapProbe { previous: unknown; stabilizationMs: number }
export class DialogueInputGap extends DialogueReadDisposition {
  // Saved only by a fenced compile job. "inspect" requests one bounded
  // fallback; a reason and digest identify a previously confirmed gap.
  probeResult?: string
  inspectAt?: Date
}
export class DialogueExcluded extends DialogueReadDisposition {
  constructor() {
    super('operational_turn')
  }
}
const gap = (reason: string) => new DialogueInputGap(reason)
const waitForInput = () => new JobDeferredError('source_not_ready', new Date(Date.now() + 5 * 60_000))
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const metadata = async (db: Db, install: string, session: string, turn: string) => {
  const { rows } = await db.query<Member>(
    'SELECT * FROM shared.memory_dialogue_members($1,$2,$3) ORDER BY id::bigint,kind',
    [install, session, turn],
  )
  const signature = digest(
    canonicalJsonString(
      rows.map((r) => [r.id, r.kind, r.hash, r.header, r.proof, new Date(r.at).toISOString()]),
    ),
  )
  return { rows, signature }
}
async function context(db: Db, install: string, session: string): Promise<Context> {
  const row = (await db.query('SELECT shared.memory_dialogue_context($1,$2) AS context', [install, session]))
    .rows[0]
  if (!row?.context) throw gap('source_reference_unavailable')
  return row.context
}
export async function checkDialogueRef(db: Db, install: string, ref: DialogueRef, lock: boolean, generation?: DialogueGeneration, originalContext?: Context) {
  const ctx = await context(db, install, ref.session)
  if(lock && generation && originalContext)await lockDialogueInput(db,generation,originalContext)
  if (
    lock && !generation &&
    !(
      await db.query("SELECT shared.lock_memory_personal_source_commit($1,'relay_event',$2,$3,FALSE) AS ok", [
        ctx.scope,
        ctx.root,
        ctx.version,
      ])
    ).rows[0]?.ok
  )
    throw Error('source_reference_changed')
  if(lock&&!generation && !(await db.query(`SELECT pg_try_advisory_xact_lock(hashtextextended('turn-dialogue:'||$1::text||':'||$2||':'||$3,0)) AS held`,
    [install,ref.session,ref.turn])).rows[0]?.held)throw Error('source_reference_changed')
  const { rows, signature } = await metadata(db, install, ref.session, ref.turn)
  if (
    rows.some((r) => r.kind === 'operation') ||
    signature !== ref.members ||
    !rows.some((r) => r.id === ref.event && r.hash === ref.eventHash && r.kind !== 'control') ||
    ref.representations?.some(alias => !rows.some(r => r.kind === 'agent_text' && r.id === alias.event && r.hash === alias.eventHash))
  )
    throw Error('source_reference_changed')
}
type MessageGroup = { anchor: Member; parts: Member[] }
function messageGroups(rows: Member[]) {
  const messages = new Map<string, Member[]>()
  for (const r of rows) {
    if (r.kind !== 'user_text' && r.kind !== 'agent_text') continue
    const h = r.header
    // A native message can contain several independently identified text blocks.
    // Only a stable part or stream groups revisions/chunks before reading bodies.
    const key = r.kind === 'user_text'
      ? JSON.stringify([r.kind, h.part_id || h.message_id || h.stream_id || h.event_id || r.id])
      : JSON.stringify([r.kind, h.part_id ? ['part', h.part_id] :
        h.stream_id ? ['stream', h.stream_id] : ['row', r.id]])
    const list = messages.get(key) ?? []
    list.push(r)
    messages.set(key, list)
  }
  const groups: MessageGroup[] = []
  const finalMessageIds = new Set(rows.filter(r => r.header.message_phase === 'final_answer' &&
    r.header.dialogue_message_id).map(r => r.header.dialogue_message_id))
  for (const list of messages.values()) {
    const eligible = list.filter(r => r.kind === 'user_text' || r.header.message_phase === 'final_answer' ||
      finalMessageIds.has(r.header.dialogue_message_id))
    let finals = eligible.filter(r => !r.header.stream_id || r.header.final === true)
    if (!finals.length) {
      if (eligible.length) throw gap('message_incomplete')
      continue
    }
    if (list[0].kind === 'user_text') {
      finals = [finals.reduce((best,r) => Number(r.header.revision ?? 0) >= Number(best.header.revision ?? 0) ? r : best)]
    } else if (['dialogue_message_id', 'message_id'].some(key =>
      new Set(finals.map(r => r.header[key]).filter(Boolean)).size > 1)) {
      throw gap('final_message_unconfirmed')
    }
    // An explicitly versioned part supersedes its older snapshots. Ties and
    // unversioned representations must agree after reconstruction.
    const versioned = finals.every(r => r.header.part_id && Number.isSafeInteger(r.header.revision))
    const latest = versioned ? finals.reduce((n,r) => Math.max(n, Number(r.header.revision)), 0) : undefined
    for (const anchor of finals) {
      if (latest !== undefined && anchor.header.revision !== latest) continue
      groups.push({anchor, parts: anchor.header.stream_id
        ? list.filter(r => r.header.stream_id === anchor.header.stream_id) : [anchor]})
    }
  }
  return groups
}
function answerId(r: Member) {
  for (const key of ['dialogue_message_id','message_id','part_id']) {
    if (typeof r.header[key] === 'string' && r.header[key])
      return JSON.stringify([key === 'part_id' ? 'part' : 'message', r.header[key]])
  }
  return JSON.stringify(['row',r.id])
}

// Wire streams and snapshots can describe the same native part/event. Retain
// its original locator and compare every complete representation before use.
function answerRepresentations(groups: MessageGroup[]) {
  const byIdentity = new Map<string, MessageGroup[]>()
  const sets: MessageGroup[][] = []
  for (const group of groups) {
    const {header} = group.anchor
    const keys = ['part_id','event_id','stream_id'].filter(k => typeof header[k] === 'string' && header[k])
      .map(k => JSON.stringify([k,header[k]]))
    const existing = keys.map(k => byIdentity.get(k)).filter(s => s !== undefined)
    const set = existing[0] ?? []
    if (existing.some(s => s !== set)) throw gap('final_message_unconfirmed')
    if (!set.length) sets.push(set)
    set.push(group)
    for (const k of keys) byIdentity.set(k,set)
  }
  for (const set of sets) {
    for (const key of ['dialogue_message_id','message_id','part_id']) {
      if (new Set(set.map(g => g.anchor.header[key]).filter(Boolean)).size > 1)
        throw gap('final_message_unconfirmed')
    }
    if (new Set(set.map(g => canonicalJsonString(g.anchor.proof))).size > 1)
      throw gap('final_message_unconfirmed')
  }
  return sets
}

function confirmFinals(sets: MessageGroup[][], terminal: Member, rows: Member[], session?: string, turn?: string) {
  const messages = new Map<unknown, Member[]>()
  for (const representations of sets) {
    const row = representations[0].anchor
    const id = answerId(row)
    const blocks = messages.get(id) ?? []
    blocks.push(row)
    messages.set(id, blocks)
  }
  if (!messages.size && terminal.header.turn_status === 'completed') throw gap('final_message_unconfirmed')
  if (messages.size <= 1) return
  // Distinct final messages need an unbroken producer-declared causal order.
  // Relay arrival time, identical prose and adjacent sequence numbers alone
  // cannot distinguish replay, independent answers or an overwritten result.
  const end = parseMemorySourceProvenance(terminal.proof)
  const unsafe = new Set(rows.filter(r => r.kind === 'control').map(r => r.proof?.invocation_id))
  if (!session || !turn || !end || end.source_role !== 'system' || end.session_id !== session || end.turn_id !== turn ||
      !end.lineage_complete || end.skill_state !== 'non_skill' || end.skill_invocation_id || unsafe.has(end.invocation_id))
    throw gap('final_message_unconfirmed')
  const chain = Array.from(messages.values(), blocks => {
    if (blocks.length !== 1) throw gap('final_message_unconfirmed')
    const proof = parseMemorySourceProvenance(blocks[0].proof)
    if (!proof || proof.session_id !== session || proof.turn_id !== turn || proof.producer !== end.producer ||
        proof.source_role !== 'assistant' || !proof.lineage_complete || proof.skill_state !== 'non_skill' ||
        proof.skill_invocation_id || unsafe.has(proof.invocation_id)) throw gap('final_message_unconfirmed')
    return proof
  })
  const last = Array.from(messages.values()).at(-1)![0]
  if (terminal.header.dialogue_message_id && terminal.header.dialogue_message_id !== last.header.dialogue_message_id)
    throw gap('final_message_unconfirmed')
  const evidence = [...rows.filter(r => r.kind === 'user_text'), ...sets.map(s => s[0].anchor), terminal]
  const admitted = admitLifecycleSources({sessionId: session, turnId: turn, events: evidence.map(r =>
    ({source_event_id: r.id, source_provenance: {memory: r.proof}}))})
  const allowed = new Set(admitted.events.map(e => e.source_event_id))
  if (!allowed.has(terminal.id) || sets.some(set => !allowed.has(set[0].anchor.id)))
    throw gap('final_message_unconfirmed')
  const roots = rows.filter(r => r.kind === 'user_text' && allowed.has(r.id) && r.proof?.source_role === 'user' &&
    !unsafe.has(r.proof.invocation_id))
  if (!roots.some(r => chain[0].derived_from_event_ids.includes(String(r.proof?.event_id))))
    throw gap('final_message_unconfirmed')
  for (const [i, proof] of chain.entries()) {
    const next = chain[i + 1] ?? end
    if (BigInt(next.sequence) <= BigInt(proof.sequence) || !next.derived_from_event_ids.includes(proof.event_id))
      throw gap('final_message_unconfirmed')
  }
}

export function selectDialogue(rows: Member[], session?: string, turn?: string) {
  const terminal = rows.filter(r => r.kind === 'turn_status' &&
    ['completed','interrupted','failed','abandoned'].includes(String(r.header.turn_status))).at(-1)
  if (!terminal) throw gap('terminal_unavailable')
  const groups = messageGroups(rows)
  if (!groups.some(g => g.anchor.kind === 'user_text')) throw gap('prompt_unavailable')
  const answers = groups.filter(g => g.anchor.kind === 'agent_text')
  // Legacy headers contain usage counters but can describe a real text block.
  // With a matching native sibling, resolve the frame from authenticated bodies
  // before a definitive multi-final decision.
  const counts = new Map<unknown,number>()
  for (const {anchor} of answers) {
    const id = anchor.header.dialogue_message_id
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const definite = answers.filter(({anchor}) => !((counts.get(anchor.header.dialogue_message_id) ?? 0) > 1 &&
    (anchor.header.dialogue_usage_only === true || anchor.header.usage)))
  const inspectUsage = definite.length !== answers.length
  confirmFinals(answerRepresentations(definite.length ? definite : answers), terminal, rows, session, turn)
  return {terminal, groups, inspectUsage}
}
// A transport ordinal identifies one immutable payload. Exact re-delivery may
// have another physical Relay locator, which remains in the inventory digest.
function streamParts(anchor: Member, parts: Member[]) {
  const positions = new Map<unknown, Member>()
  for (const part of parts) {
    const ordinal = part.header.chunk_seq
    const prior = positions.get(ordinal)
    if (prior && (!prior.hash || prior.hash !== part.hash ||
        canonicalJsonString(prior.header) !== canonicalJsonString(part.header) ||
        canonicalJsonString(prior.proof) !== canonicalJsonString(part.proof))) throw gap('message_incomplete')
    if (!prior || part.id === anchor.id) positions.set(ordinal, part)
  }
  return [...positions.values()].sort((a,b) => Number(a.header.chunk_seq) - Number(b.header.chunk_seq))
}
function selectDialogueHeaders(rows: Member[], session: string, turn: string) {
  try {
    const selection = selectDialogue(rows, session, turn)
    // The final sequence is zero-indexed: an incomplete inventory cannot
    // produce a valid answer. The reader still checks offsets, bytes and hash.
    const missingParts = selection.groups.some(({ anchor, parts }) =>
      anchor.kind === 'agent_text' && anchor.header.stream_id &&
      typeof anchor.header.chunk_seq === 'number' && anchor.header.chunk_seq + 1 !== streamParts(anchor,parts).length)
    return missingParts ? gap('message_incomplete') : selection
  } catch (error) {
    if (error instanceof DialogueInputGap) return error
    throw error
  }
}

function matchesTextHash(text: string, hash: unknown) {
  return typeof hash === 'string' && /^([a-f0-9]{16}|[a-f0-9]{32}|[a-f0-9]{64})$/.test(hash) &&
    digest(text).startsWith(hash)
}
export function readDialogueText(anchor: Member, parts: Member[], bodies: Map<string, Header>) {
  const body = bodies.get(anchor.id)
  if (!body || body.truncated === true) throw gap('message_incomplete')
  if (!anchor.header.stream_id) {
    const text = body.snapshot || body.text
    if (typeof text !== 'string' || !text ||
        ('total_bytes' in anchor.header && Buffer.byteLength(text) !== anchor.header.total_bytes) ||
        ('content_hash' in anchor.header && !matchesTextHash(text,anchor.header.content_hash)))
      throw gap('message_incomplete')
    return text
  }
  if (parts.some(r => !bodies.has(r.id))) throw gap('message_incomplete')
  const ordered = streamParts(anchor, parts)
  let bytes = 0
  const text = ordered
    .map((r, i) => {
      const payload = bodies.get(r.id)
      if (!payload || payload.truncated === true) throw gap('message_incomplete')
      const part = r.id === anchor.id && !('text' in payload) ? '' : payload.text
      if (typeof part !== 'string' || r.header.chunk_seq !== i || r.header.byte_offset !== bytes)
        throw gap('message_incomplete')
      bytes += Buffer.byteLength(part)
      return part
    })
    .join('')
  if (
    !bytes || ordered.at(-1)?.id !== anchor.id ||
    bytes !== anchor.header.total_bytes ||
    !matchesTextHash(text,anchor.header.content_hash)
  )
    throw gap('message_incomplete')
  return text
}
// Keep the historical shape aligned with Relay session_event_body_header.
// Unknown content or a missing stream/snapshot can never be discarded as usage.
const accountingKeys = new Set(['type','session_id','turn_id','source_turn_id','turn_origin','turn_confidence',
  'actor_scope','flow_scope','content_class','classifier_version','dialogue_message_id','message_phase',
  'event_id','seq','memory_source','model','usage','usage_meta'])
function headerUsageFrame(anchor: Member) {
  return anchor.header.dialogue_usage_only === true && /^[a-f0-9]{64}$/.test(anchor.hash)
}
function legacyUsageFrame(anchor: Member, body: Header | undefined) {
  if (!body || body.type !== 'agent_text' || !body.usage || typeof body.usage !== 'object' ||
      Array.isArray(body.usage) || !body.usage_meta || typeof body.usage_meta !== 'object') return false
  const id = anchor.header.dialogue_message_id
  const usage = body.usage_meta as Header
  return typeof id === 'string' && !!id && body.dialogue_message_id === id &&
    usage.version === 1 && usage.provider === 'claude-code' && usage.mode === 'cumulative' &&
    usage.source_usage_id === id && usage.request_id === id &&
    Object.keys(body).every(key => accountingKeys.has(key))
}

export function resolveDialogueAnswers(answers: MessageGroup[], bodies: Map<string, Header>) {
  const usage = answers.filter(({anchor}) => headerUsageFrame(anchor) ||
    legacyUsageFrame(anchor, bodies.get(anchor.id)))
  const usageIds = new Set(usage.map(g => g.anchor.id))
  const sets = answerRepresentations(answers.filter(g => !usageIds.has(g.anchor.id)))
  const texts = new Map<string, string>()
  const aliases = new Map<string, Member[]>()
  const realMessages = new Set<unknown>()
  for (const [first, ...others] of sets) {
    const text = readDialogueText(first.anchor, first.parts, bodies)
    for (const duplicate of others) {
      if (readDialogueText(duplicate.anchor, duplicate.parts, bodies) !== text)
        throw gap('final_message_unconfirmed')
    }
    texts.set(first.anchor.id, text)
    if (others.length) aliases.set(first.anchor.id, others.map(g => g.anchor))
    for (const group of [first, ...others]) {
      if (text && group.anchor.header.dialogue_message_id) realMessages.add(group.anchor.header.dialogue_message_id)
    }
  }
  if (usage.some(g => !realMessages.has(g.anchor.header.dialogue_message_id))) throw gap('message_incomplete')
  return {texts,aliases}
}

// The terminal producer certifies the inventory of one completed native turn.
// Relay independently authenticates the accepted dispatch and stamps its sequence.
// Bind both identities and reassembled bytes before using the terminal as evidence.
export function certifiedCodexDialogue(
  terminal: Member,
  messages: Member[],
  texts: ReadonlyMap<string, string>,
  unsafe: ReadonlySet<unknown>,
  session: string,
  turn: string,
) {
  const cert = parseMemorySourceProvenance(terminal.proof)
  if (
    !cert || cert.producer !== 'codex' || cert.source_role !== 'system' ||
    cert.session_id !== session || cert.turn_id !== turn || terminal.header.turn_status !== 'completed' ||
    !cert.event_id.startsWith('codex-dialogue-v1:') || !/^dialogue:[a-f0-9]{64}$/.test(cert.invocation_id) ||
    !cert.lineage_complete || cert.skill_state !== 'non_skill' || cert.skill_invocation_id ||
    cert.derived_from_event_ids.length !== 1 || unsafe.has(cert.invocation_id)
  ) return

  const prompts = messages.filter(m => m.kind === 'user_text')
  const answers = messages.filter(m => m.kind === 'agent_text')
  const roots = prompts.filter(m => m.proof?.event_id === cert.derived_from_event_ids[0])
  if (roots.length !== 1 || prompts.length > 2 || answers.length !== 1) return
  const prompt = roots[0]
  const answer = answers[0]
  const root = parseMemorySourceProvenance(prompt.proof)
  if (
    !root || root.producer !== 'codex' || root.session_id !== session || root.turn_id !== turn ||
    !/^input:[a-f0-9]{64}$/.test(root.event_id) || root.invocation_id !== root.event_id ||
    root.source_role !== 'user' || root.skill_state !== 'non_skill' || !root.lineage_complete ||
    root.skill_invocation_id || root.parent_invocation_id || root.derived_from_event_ids.length ||
    (root.accepted_input_event_id !== undefined && root.accepted_input_event_id !== root.event_id) ||
    (cert.accepted_input_event_id !== undefined && cert.accepted_input_event_id !== root.event_id) ||
    unsafe.has(root.invocation_id) || cert.parent_invocation_id !== root.invocation_id ||
    BigInt(cert.sequence) <= BigInt(root.sequence)
  ) return
  const promptText = texts.get(prompt.id)
  const answerText = texts.get(answer.id)
  if (!promptText || !answerText || typeof answer.header.part_id !== 'string' ||
      answer.header.message_phase !== 'final_answer') return
  const fingerprint = digest([
    session, turn, root.event_id, cert.invocation_id, digest(promptText), digest(answer.header.part_id), digest(answerText),
  ].join('\0'))
  if (cert.event_id !== 'codex-dialogue-v1:' + fingerprint) return
  const echo = prompts.find(m => m !== prompt)
  if (echo && (typeof echo.header.part_id !== 'string' ||
      'dialogue:' + digest(echo.header.part_id) !== cert.invocation_id || texts.get(echo.id) !== promptText)) return
  // The raw answer locator still identifies the content. The terminal sequence
  // identifies the later producer observation which established its lineage.
  return {echo: echo?.id, answer: answer.id, proof: {...cert, source_role: 'assistant' as const}}
}

export async function prepareDialogue(pool: pg.Pool, install: string, session: string, turn: string,
  gapProbe?: DialogueGapProbe, generation?: DialogueGeneration,
) {
  const ctx = await context(pool, install, session),
    root = { kind: 'relay_event' as const, key: ctx.root }
  const { rows, signature } = await metadata(pool, install, session, turn)
  try {
    if (rows.some((r) => r.kind === 'operation')) throw new DialogueExcluded()
    const selection = selectDialogueHeaders(rows, session, turn)
    if (gapProbe) {
      // A previous fenced fallback checked the exact same authenticated members.
      // A changed prompt, reply, stream or control marker changes the signature.
      if (typeof gapProbe.previous === 'string' && gapProbe.previous.startsWith(signature + ':')) {
        const reason = gapProbe.previous.slice(signature.length + 1)
        if (['message_incomplete', 'final_message_unconfirmed', 'prompt_unavailable', 'terminal_unavailable'].includes(reason))
          throw gap(reason)
      }
      if (selection instanceof DialogueInputGap && gapProbe.previous !== 'inspect' &&
          rows.some(r => r.kind === 'user_text') &&
          (selection.reason === 'final_message_unconfirmed' || selection.reason === 'message_incomplete')) {
        const now = Date.now()
        const latest = rows.reduce((last, row) => Math.max(last, new Date(row.at).getTime()), 0)
        const due = Math.min(latest, now) + gapProbe.stabilizationMs
        if (due > now) {
          selection.probeResult = 'inspect'
          selection.inspectAt = new Date(due)
          throw selection
        }
      }
    }
    const reader = createObservedSourceReader(pool, sourcePoolContext(pool).archive,turn,generation && {turn,generation:generation.generation,storage:ctx.version.storage,authorization:ctx.version.authorization})
    const bodies = new Map<string, Header>()
    async function loadBodies(parts: Member[]) {
      const unique = [...new Map(parts.map(r => [r.id,r])).values()]
      for (let start = 0; start < unique.length; start += 256) {
        const batch = unique.slice(start, start + 256)
        const page = await reader.getHeads(
          ctx.scope,
          root,
          batch.map((r) => r.id),
        )
        if (canonicalJsonString(page.version) !== canonicalJsonString(generation?{...ctx.version,content:generation.generation}:ctx.version)) throw waitForInput()
        const expected = new Map(batch.map((r) => [r.id, r.hash]))
        for (const b of await reader.resolveBodies(ctx.scope, root, [...page.heads], page.version)) {
          if (expected.get(b.head.canonicalKey) !== b.head.contentHash) throw waitForInput()
          bodies.set(b.head.canonicalKey, b.payload as Header)
        }
      }
    }
    // In a complete turn (or the single fallback), classify prompts before
    // reading any answer. Text-only operational requests never become gaps.
    const prompts = selection instanceof DialogueInputGap
      ? messageGroups(rows.filter(r => r.kind === 'user_text'))
      : selection.groups.filter(g => g.anchor.kind === 'user_text')
    await loadBodies(prompts.flatMap((group) => group.parts))
    const texts = new Map<string, string>()
    for (const { anchor, parts } of prompts) {
      const text = readDialogueText(anchor, parts, bodies)
      if (isOperationalDialogueText(text, 'user')) throw new DialogueExcluded()
      texts.set(anchor.id, text)
    }
    if (selection instanceof DialogueInputGap) throw selection
    const { terminal, groups } = selection
    const answers = groups.filter((group) => group.anchor.kind === 'agent_text')
    await loadBodies(answers.filter(g => !headerUsageFrame(g.anchor)).flatMap(g => g.parts))
    const resolved = resolveDialogueAnswers(answers, bodies)
    for (const [id, text] of resolved.texts) {
      if (isOperationalDialogueText(text, 'assistant')) throw new DialogueExcluded()
      texts.set(id, text)
    }
    const dialogue = groups.filter(g => texts.has(g.anchor.id))
    if (selection.inspectUsage)
      confirmFinals(dialogue.filter(g => g.anchor.kind === 'agent_text').map(g => [g]),terminal,rows,session,turn)
    const makeRef = (row: Member): DialogueRef => ({
      kind: 'relay_turn_v1',
      session,
      turn,
      members: signature,
      event: row.id,
      eventHash: row.hash,
    })
    const unsafeInvocations = new Set(
      rows.filter((r) => r.kind === 'control').map((r) => r.proof?.invocation_id),
    )
    const certified = certifiedCodexDialogue(terminal, dialogue.map(g => g.anchor), texts, unsafeInvocations, session, turn)
    const events: PreparedEvent[] = dialogue.filter(g => g.anchor.id !== certified?.echo).map(({ anchor, parts }) => {
      const text = texts.get(anchor.id)!,
        payload = { text },
        ref: DialogueRef = {
          ...makeRef(anchor),
          textSha256: digest(text),
          partCount: parts.length,
          ...(resolved.aliases.has(anchor.id) ? {representations: resolved.aliases.get(anchor.id)!
            .map(r => ({event: r.id, eventHash: r.hash}))} : {}),
          ...(typeof anchor.header.stream_id === 'string' ? { stream: anchor.header.stream_id } : {}),
        }
      // Task span handles remain UUID-shaped. Raw identities always live in the locator.
      const hex = digest(install + ':relay:' + anchor.id)
      const id = [
        hex.slice(0, 8),
        hex.slice(8, 12),
        '5' + hex.slice(13, 16),
        'a' + hex.slice(17, 20),
        hex.slice(20, 32),
      ].join('-')
      const native = certified?.answer === anchor.id ? certified.proof : anchor.proof
      const valid =
        native &&
        !unsafeInvocations.has(native.invocation_id) &&
        (anchor.kind === 'user_text'
          ? native.source_role === 'user'
          : ['assistant', 'summary'].includes(String(native.source_role)))
      // Keep an existing negative producer proof and its invocation identity.
      // Null loses the distinction between absent evidence and an unsafe sibling.
      const memory = valid || !native ? native : {
        ...native, lineage_complete: false, skill_state: native.skill_state === 'skill' ? 'skill' : 'unknown',
      }
      return {
        source_event_id: id,
        installation_id: install,
        session_id: session,
        turn_id: turn,
        origin: 'canonical',
        origin_position: anchor.id,
        event_type: anchor.kind,
        occurred_at: new Date(anchor.at),
        payload_hash: canonicalPayloadHash(payload),
        classification: {},
        source_provenance: { memory, dialogue: ref },
        body_reclaimed_at: null,
        row_version: signature,
        payload,
      }
    })
    const ref = makeRef(terminal)
    return {
      events,
      ref,
      terminal,
      assertCurrent: (db: Db, options?: { forCommit?: boolean }) =>
        checkDialogueRef(db, install, ref, options?.forCommit === true,generation,ctx),
    }
  } catch (error) {
    if (error instanceof DialogueInputGap && gapProbe && !error.probeResult) {
      const checked = signature + ':' + error.reason
      if (gapProbe.previous !== checked) error.probeResult = checked
    }
    if (error instanceof DialogueReadDisposition){
      error.inputDigest=signature
      error.assertCurrent = async (db) => {
        if(generation)await lockDialogueInput(db,generation,ctx)
        const current = await metadata(db, install, session, turn)
        if (current.signature !== signature) throw waitForInput()
        if(generation)return
        const lock = await db.query(
          "SELECT shared.lock_memory_personal_source_commit($1,'relay_event',$2,$3,FALSE) AS ok",
          [ctx.scope, ctx.root, ctx.version],
        )
        if (!lock.rows[0]?.ok) throw waitForInput()
      }
    }
    throw error
  }
}
