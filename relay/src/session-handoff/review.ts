import { previewDigest, type Entry } from './service.js'

// Never reconstruct a preview from its source events. A native echo is optional,
// but without one only the references (and no material body) can be shared.
export async function confirmedReviewText(record: Entry, echo: {
  row:string; session_id:string; daemon_id:string; msg_id:string; turn_id:string; text:string
}) {
  const t=record.target
  if(!t || record.mode!=='review' || record.operation!=='deliver' || record.phase!=='accepted' ||
    !['native_ack','native_echo'].includes(record.evidence??'') || !record.confirmed_at ||
    !record.refs.length || !record.refs.every(r=>r.origin==='event' && !!r.event_id) ||
    t.row!==echo.row || t.session_id!==echo.session_id || t.daemon_id!==echo.daemon_id ||
    record.request_id!==echo.msg_id || !echo.turn_id ||
    (record.received_turn_id && record.received_turn_id!==echo.turn_id) ||
    await previewDigest(echo.text)!==record.preview_sha256) throw Error('denied')
  return echo.text
}
