import type { InjectionKey } from 'vue'
import type { Action, Catalog, FilePreview, Identity, RecordView } from '../types/sessionHandoff'
export type { Action, Catalog, FilePreview, Identity, RecordView, Section, Mode } from '../types/sessionHandoff'

export type Origin = Pick<Identity,'daemon_id'|'session_id'>
export interface HandoffClient {
  // Changes on account, Relay or capability generation change.
  scope: string
  available(source: Origin): boolean
  catalog(source: Origin): Promise<Catalog>
  reviewFiles?(source:Identity):Promise<FilePreview>
  submit(action: Action): Promise<RecordView>
  check(source: Identity, request_id: string): Promise<RecordView>
  open(target: Identity, source: Identity): void
}
export const handoffKey: InjectionKey<HandoffClient> = Symbol('handoff')
export const copy = {
  zh: {
    access:{disabled:'此账号尚未启用交接。',unavailable:'暂时无法核验交接权限，请恢复连接后重试。',denied:'当前账号或主机没有交接授权。',history:'仅可查看交接记录。',enabled:''},
    inspectOnly:'主机检查只读，不能据此投递。当前没有可核验的文件授权。',
    submitRejected:'提交被拒绝。请刷新记录核对请求号，重新选材前先确认历史结果。',
    notSubmitted:'预览未通过核验，本次未提交。请刷新记录，重新选材、删减并确认。',
    closeWarning:'关闭窗口会清除本次删减稿。返回选材可保留相同材料的编辑。',
    diagnostics:{
      target:'无法核实原接收方及其版本。',source:'来源主机或会话已变化。',revision:'来源会话版本已变化。',cursor:'交接记录已更新，请先核对原请求。',
      materials:'已选材料或其核验凭据已变化。',files:'无法确认文件复核权限。',generation:'登录或授权范围已变化。',
      denied:'当前访问被拒绝，请核对账号和权限。',unverifiable:'缺少可核实的版本信息。',unavailable:'暂时无法核验，请稍后重试。',
      recovered:'来源和选材核验一致，已保留本窗口的编辑。',closed:'已关闭交接并清除草稿。'
    },
    draftOffline:'暂时无法核验来源。删减后的草稿仅保留在本窗口，核验前无法投递。',
    retryDraft:'重新核验来源和选材',draftReset:'原草稿已失效或选材已变化。请重新选择材料。载入原文后须重新删减并核验。',
    rebuild:'载入原文并重新删减',draftCheck:'请核对删减后的正文和接收方。附带文件时，请重新预览并确认版本。',
    confirmDraft:'我已核对删减后的正文和接收方，仅投递所选材料。',
    noVerifiedAnswer:'暂时无法核实已完成的回答。请等原会话同步后重新核对，无需再发一条消息。手填内容不能用于只读复核。',
    recheckDone:'重新核对已完成事项',fileReturn:'已切回交接窗口。请重新预览文件，核对接收方和版本后再次确认。',
    viewNote:'查看复核意见', hideNote:'收起复核意见', historyOnly:'当前仅可查看交接记录。',
    attach:'附上已授权文件', materialOnly:'当前仅复核所选材料。文件默认不发送。',
    fileCreate:'先创建空的只读会话，然后预览文件并确认接收方。', fileLoading:'正在读取已授权文件…',
    fileReload:'重新预览文件', fileChanged:'请重新预览并确认当前版本。原确认已失效。',
    fileDenied:'文件授权已失效。请核对账号和权限后重新打开交接。',
    fileUnavailable:'无法读取授权清单。请检查主机连接、文件权限和清单大小后重试。',
    fileOverflow:'仅支持 1–8 项，单文件最多 20000 字节，合计最多 24000 字节。请缩小授权范围。',
    fileNetwork:'读取超时或连接中断。尚未投递，请重新预览。',fileTarget:'请选择同一主机的只读目标和已核验的完成事项。',
    fileRejected:'文件未投递。请核对版本、权限和目标是否空闲，再重新预览。',
    title:'交接会话', goal:'目标', decisions:'已确认决定', done:'已完成事项', attempts:'失败尝试',
    open:'未解决问题', resources:'资源引用', next:'下一步', execute:'接续执行', review:'只读复核',
    target:'选择目标', create:'新建会话', deliver:'投递材料', preview:'编辑预览', edit:'返回选材',
    safe:'已停止原写入，或已隔离目标工作区', cross:'授权跨主机发送所选文本与引用，不迁移文件',
    fileNote:'字符数包含文件附件。请删去说明中的敏感信息，审批与控制权保留在原会话。',
    note:'仅发送预览正文。请删去敏感信息。审批与控制权保留在原会话。',
    creating:'正在请求创建空会话，尚未投递材料。', sending:'正在投递，等待目标接收回执。', refresh:'刷新交接记录',
    awaitCreate:'创建同步可能超过一分钟。材料尚未投递。稍后核对原请求，或从原会话重新打开交接。请勿重复创建。',
    awaitDelivery:'尚未确认目标是否接收。请核对原请求，不要重复投递。关闭后可从原会话重新查看。',
    noDelivery:'材料未投递。请核对权限并重新选择已有目标，无需重新创建。', createdLinked:'会话已建，投递结果见关联记录',
    waiting:'等待核对', result_unknown:'结果未知，请核对原请求', failed:'失败', created:'会话已建，尚未投递',
    accepted:'目标已接收', check:'核对原请求', enter:'进入目标会话', history:'交接记录',
    denied:'无权访问或当前不可用', directory:'目录不可用', changed:'会话已变化。请刷新交接记录，按原请求号核对结果。请勿重复创建或投递。',
    conflict:'回执冲突', rejected:'目标拒绝', unconfirmed:'未取得可靠回执', long:'材料过长，请删减至 32000 字符以内',
    loading:'正在核对…', close:'关闭', empty:'没有可用目标', manual:'手动填写', source:'来源', again:'开始另一笔交接',
    manualReview:'只读复核仅支持原始提问和已核验的回答。请返回选材，移除手填项或未核验的回答。',
    prepare:'仅创建空会话，完成后再确认投递', reviewNote:'仅使用只读沙箱。复核意见由人确认后返回。'
  },
  en: {
    access:{disabled:'Handoff is not enabled for this account.',unavailable:'Handoff verification unavailable. Reconnect and retry.',denied:'Handoff access is not granted for this account or host.',history:'Handoff history only.',enabled:''},
    inspectOnly:'Host inspection is read-only. File delivery requires separate verified access.',
    submitRejected:'Submission rejected. Refresh history and check the request ID before selecting materials again.',
    notSubmitted:'Preview could not be verified. Nothing submitted. Refresh history, reselect, redact and confirm.',
    closeWarning:'Closing clears this draft. Back to selection keeps edits for the same material.',
    diagnostics:{
      target:'Cannot verify the original recipient and version.',source:'Source host or session changed.',revision:'Source session version changed.',cursor:'Handoff history changed. Check the original request first.',
      materials:'Selected material or its evidence changed.',files:'File review permission could not be verified.',generation:'Login or authorization scope changed.',
      denied:'Access denied. Check the account and permissions.',unverifiable:'Version evidence is missing.',unavailable:'Verification unavailable. Try again later.',
      recovered:'Source and selection verified. Edits kept in this window.',closed:'Handoff closed and draft cleared.'
    },
    draftOffline:'Source verification unavailable. Your draft stays in this window. Delivery is locked until verification succeeds.',
    retryDraft:'Recheck source and selection',draftReset:'Draft expired or selection changed. Reselect the material, then redact and verify the original text again.',
    rebuild:'Load original text for redaction',draftCheck:'Check the edited text and recipient. Preview any attached files again and confirm the version.',
    confirmDraft:'I checked the edited text and recipient. Send only the selected material.',
    noVerifiedAnswer:'No verified answer is available yet. Recheck after the source syncs. No new message is needed. Manual notes cannot be used for read-only review.',
    recheckDone:'Recheck completed answers',fileReturn:'You returned to handoff. Preview the files again and confirm the recipient and version.',
    viewNote:'View feedback', hideNote:'Hide feedback', historyOnly:'You can only view handoff history.',
    attach:'Attach authorized files', materialOnly:'Materials only. Files are excluded by default.',
    fileCreate:'Create an empty read-only session first, then preview the files and confirm the recipient.',
    fileLoading:'Reading authorized files…',fileReload:'Preview files again',
    fileChanged:'The previous confirmation expired. Preview and confirm the current version.',
    fileDenied:'File access expired. Check the account and permissions, then reopen handoff.',
    fileUnavailable:'Cannot read the authorized set. Check the host, permissions and file limits, then retry.',
    fileOverflow:'Authorize 1–8 files, up to 20,000 bytes each and 24,000 bytes total.',
    fileNetwork:'Connection lost or timed out. Nothing sent. Preview again.',
    fileTarget:'Choose a verified answer and a read-only destination on this host.',
    fileRejected:'Files not delivered. Check version, access and destination availability, then preview again.',
    title:'Hand off session', goal:'Goal', decisions:'Decisions', done:'Completed', attempts:'Failed attempts',
    open:'Open questions', resources:'References', next:'Next step', execute:'Continue work', review:'Read-only review',
    target:'Choose destination', create:'Create session', deliver:'Send material', preview:'Edit preview', edit:'Back to selection',
    safe:'Source writes have stopped or the destination workspace is isolated', cross:'Allow selected text and references across hosts. No files will move.',
    fileNote:'The character count includes the attachment. Remove sensitive details from the note. Approvals and control stay with the source.',
    note:'Only the preview text is sent. Remove sensitive details. Approvals and control stay with the source.',
    creating:'Requesting an empty session. No material sent.', sending:'Sending material. Waiting for a destination receipt.', refresh:'Refresh history',
    awaitCreate:'Creation can take over a minute to sync. No material sent. Check the original request later or reopen handoff from the source. Do not create again.',
    awaitDelivery:'Receipt not confirmed. Check the original request without resending. Reopen handoff from the source to check later.',
    noDelivery:'Material was not delivered. Check access and reselect the existing destination. No new session is needed.', createdLinked:'Created. See linked delivery for its outcome',
    waiting:'Awaiting verification', result_unknown:'Outcome unknown. Check the original request.', failed:'Failed', created:'Created, material not sent',
    accepted:'Received by destination', check:'Check original request', enter:'Open destination', history:'Handoff history',
    denied:'Access denied or unavailable', directory:'Directory unavailable', changed:'Session changed. Refresh history and check the original request ID. Do not create or send again.',
    conflict:'Conflicting receipts', rejected:'Rejected by destination', unconfirmed:'Receipt unavailable', long:'Reduce material to 32,000 characters or fewer.',
    loading:'Checking…', close:'Close', empty:'No available destinations', manual:'Enter manually', source:'Source', again:'Start another handoff',
    manualReview:'Review requires original prompts or verified answers. Remove manual entries and unverified answers.',
    prepare:'Create an empty session first, then confirm delivery.', reviewNote:'Read-only sandbox only. A person confirms feedback before returning it.'
  }
}

// Only pass the current authorized catalog. Board uses session_id as its map
// key, so verify the original host and row before exposing a summary.
export function handoffEvidence(origin: Identity, catalog: Catalog, lang:'zh'|'en') {
  const match=(s:Identity)=>s.daemon_id===origin.daemon_id && s.session_id===origin.session_id && s.row===origin.row
  if(!match(catalog.source) || catalog.source.revision!==origin.revision) return []
  const labels=copy[lang]
  return catalog.history.filter(r=>match(r.source)).map(r=>({
    source:'handoff' as const,id:r.request_id,
    summary:[labels[r.mode],labels[r.operation],labels[r.phase],r.reason && labels[r.reason]].filter(Boolean).join(' · ')
  }))
}

// This is display and entry gating only. Inspection never grants handoff rights.
export type HandoffStatus='enabled'|'history'|'disabled'|'unavailable'|'denied'
type AccessView={
  current:{readonly value:{hosts:readonly string[];allow:readonly string[];revision:string}|null}
  failure:{readonly value:string|null}
}
export function handoffStatus(pilot:AccessView|null,client:HandoffClient|null,row:Origin):HandoffStatus{
  if(!row.session_id || !row.daemon_id)return 'unavailable'
  if(pilot){
    if(pilot.failure.value==='unavailable')return 'unavailable'
    if(pilot.failure.value==='denied')return 'denied'
    const grant=pilot.current.value
    if(!grant?.revision || !Array.isArray(grant.hosts) || !Array.isArray(grant.allow))return 'unavailable'
    if(!grant.allow.includes('handoff') && !grant.allow.includes('handoff.read'))return 'disabled'
    if(!grant.hosts.includes(row.daemon_id))return 'denied'
    if(!client?.scope || !client.available(row))return 'unavailable'
    return grant.allow.includes('handoff')?'enabled':'history'
  }
  return client?.scope && client.available(row)?'enabled':'disabled'
}
export function personalHandoffRow(row:{
  __cached?:boolean; __pendingDelete?:boolean; archived_at?:unknown
  is_subagent?:boolean; team_binding?:unknown; managed_by_team?:boolean
}){
  return !row.__cached && !row.__pendingDelete && !row.archived_at &&
    !row.is_subagent && !row.team_binding && !row.managed_by_team
}
