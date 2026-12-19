import type { Progress } from './progress.js'

export type ActivityEvent = 'start' | 'update' | 'end'
export type ActivityAction = { event:ActivityEvent,token:string,state:Progress }
type Installation = {
  dismissed:boolean
  start_token:string|null
  activity_token:string|null
  last_state:Progress|null
  ended_phase:'completed'|'failed'
}
export function activityAction(i:Installation,state:Progress|null):ActivityAction | null {
  if (i.dismissed) return null
  if (!state) {
    if (!i.activity_token) return null
    return { event:'end',token:i.activity_token,state:{
      sessionID:i.last_state?.sessionID ?? '',running:0,waiting:0,phase:i.ended_phase,
      startedAt:i.last_state?.startedAt ?? Math.floor(Date.now()/1000),
    } }
  }
  if (i.activity_token) {
    if (i.last_state && Object.entries(state).every(([k,v]) => i.last_state![k as keyof Progress] === v)) return null
    return {event:'update',token:i.activity_token,state}
  }
  if (!i.start_token || i.last_state) return null
  return {event:'start',token:i.start_token,state}
}
