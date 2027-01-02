import { createHash } from 'node:crypto'
import type { Authorization, Endpoint } from './review-notes.js'

export interface FileSnapshot {
  directory: string
  head: string | null
  files: {
    path: string
    op: 'add' | 'modify' | 'delete' | 'unchanged'
    bytes: number
    sha256: string
  }[]
  version: string
}

export interface FilePin {
  userId: number
  source: Endpoint
  target: Endpoint
  request_id: string
  grant: string
  primary: string
  reviewer: string
  preview_sha256: string
  original: FileSnapshot
}

export interface FileRead {
  pin: FilePin
  current: FileSnapshot | null
  received_sha256: string | null
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const hash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const empty = sha('')
const compare = (a: string,b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))

// Only the host can verify the allowlist, root identity and absence of links.
// Do not normalize dangerous input into another apparently authorized path.
function validPath(path: string) {
  return typeof path === 'string' && Buffer.from(path).toString() === path &&
    !/[\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
}

// Rebuild canonical JSON: jsonb does not preserve property order. The caller
// supplies measurements, never a client-provided path to open or file body.
export function fileVersion(snapshot: Omit<FileSnapshot,'version'>) {
  const {directory,head} = snapshot
  if (!hash(directory) || (head !== null && (typeof head !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))) || !Array.isArray(snapshot.files) ||
      !snapshot.files.length) throw Error('changed')
  const files = snapshot.files.map(entry => {
    const {path,op,bytes,sha256} = entry
    if (!validPath(path) || Object.keys(entry).some(k => !['path','op','bytes','sha256'].includes(k)) ||
        !['add','modify','delete','unchanged'].includes(op) || !Number.isSafeInteger(bytes) ||
        bytes < 0 || !hash(sha256) || (bytes === 0) !== (sha256 === empty) ||
        (op === 'delete' && bytes !== 0)) throw Error('changed')
    return {path,op,bytes,sha256}
  }).sort((a,b) => compare(a.path,b.path))
  if (new Set(files.map(f => f.path)).size !== files.length) throw Error('changed')
  return sha(JSON.stringify({directory,head,files}))
}

function verify(snapshot: FileSnapshot) {
  if (!snapshot || snapshot.version !== fileVersion(snapshot)) throw Error('changed')
}

export function assertFileVersion(original: FileSnapshot, current: FileSnapshot | null) {
  verify(original)
  if (!current || current.version !== original.version) throw Error('changed')
  verify(current)
}

function sameEndpoint(a: Endpoint, b: Endpoint) {
  return a && a.row === b.row && a.revision === b.revision &&
    a.session_id === b.session_id && a.daemon_id === b.daemon_id
}

// Called only with a server-authorized delivery. echoSHA is computed from the
// actual unique native input in ReviewNotes, never inferred from source refs.
export function projectReviewFiles(auth: Authorization, data: FileRead, echoSHA: string | null) {
  const {pin,current,received_sha256} = data
  const r = auth.record
  if (!pin || pin.userId !== auth.userId || pin.grant !== auth.grant ||
      pin.primary !== auth.primary || pin.reviewer !== auth.reviewer ||
      !auth.readOnly || auth.primary === auth.reviewer) throw Error('denied')
  if (pin.request_id !== r.request_id || !sameEndpoint(pin.source,r.source) ||
      !sameEndpoint(pin.target,r.target) || !hash(pin.preview_sha256) ||
      pin.preview_sha256 !== r.preview_sha256 ||
      (received_sha256 !== null && received_sha256 !== pin.preview_sha256) ||
      (echoSHA !== null && echoSHA !== pin.preview_sha256)) throw Error('changed')
  const original = pin.original
  verify(original)
  if (current !== null) verify(current)
  const received = received_sha256 !== null && echoSHA !== null
  const now = new Map(current?.files.map(f => [f.path,f]))
  const files = original.files.map(f => {
    const live = now.get(f.path)
    const changed = !live || live.op !== f.op || live.bytes !== f.bytes || live.sha256 !== f.sha256
    return {path:f.path,op:f.op,changed:current ? changed : null}
  }).sort((a,b) => compare(a.path,b.path))
  const reason = !received ? 'receipt' : !current ? 'unavailable' :
    original.directory !== current.directory ? 'directory' :
    original.head !== current.head ? 'head' :
    files.length !== now.size || files.some(f => !now.has(f.path)) ? 'scope' :
    original.version !== current.version ? 'content' : null
  const status = !received || !current ? 'unknown' : reason ? 'stale' : 'current'
  return {status,reason,files,reviewed_version:original.version,current_version:current?.version ?? null,
    reviewed_head:original.head,current_head:current?.head ?? null,
    receipt:received ? 'native_echo' : 'missing',independent_tests:'unverified',
    platform:'missing',trustedPassed:false} as const
}
