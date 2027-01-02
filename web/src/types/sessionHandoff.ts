export type Section = 'goal'|'decisions'|'done'|'attempts'|'open'|'resources'|'next'
export type Mode = 'execute'|'review'
export interface Identity {
  daemon_id: string
  session_id: string
  row: string
  revision: string
}
export interface Destination extends Identity {
  title: string
  agent: string
  cwd: string
  modes: Mode[]
}
// An opaque grant for a directory + agent + permission preset. No arbitrary path input.
export interface Creation {
  id: string
  daemon_id: string
  agent: string
  cwd: string
  modes: Mode[]
}
export interface Material {
  reviewable?: boolean
  section: Section
  event_id: string
  turn_id?: string
  request_id?: string
  text: string
}
export interface ReviewFile {
  path:string
  op:'add'|'modify'|'delete'|'unchanged'
  bytes:number
  sha256:string
}
export interface FilePreview {
  snapshot:{directory:string; head:string; version:string; files:ReviewFile[]}
  suffix:string
  text:string[]
  total:number
}
export interface Catalog {
  file_review?:boolean
  cursor?: string
  source: Identity
  materials: Material[]
  targets: Destination[]
  create: Creation[]
  history: RecordView[]
}
export type Phase = 'waiting'|'result_unknown'|'failed'|'created'|'accepted'
export type MaterialRef =
  | {origin:'event',section:Section,event_id:string,turn_id?:string,request_id?:string}
  | {origin:'manual',section:Section,material_id:string}
export interface RecordView {
  request_id: string
  source: Identity
  target?: Identity
  mode: Mode
  operation: 'create'|'deliver'
  create_request_id?: string
  refs: MaterialRef[]
  confirmed_at?: string
  preview_sha256?: string
  received_turn_id?: string
  phase: Phase
  reason?: 'denied'|'directory'|'changed'|'rejected'|'conflict'|'unconfirmed'
  evidence?: 'native_ack'|'native_echo'
}
export type Action = {
  cursor?: string
  source: Identity
  request_id: string
  mode: Mode
  cross_host: boolean
} & ({
  operation: 'create'
  grant: string
} | {
  operation: 'deliver'
  target: Identity
  create_request_id?: string
  confirmed: true
  stopped_or_isolated: boolean
  selected: {section: Section,event_id?: string}[]
  content: string
  file_review?:{version:string}
})
