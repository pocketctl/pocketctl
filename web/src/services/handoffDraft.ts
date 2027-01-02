// Keep this comparison side-effect free. Only fixed codes can leave it, never
// catalog fields, selection values, error messages or fingerprints of content.
type Item = {
  section:string; event_id:string; turn_id?:string; request_id?:string
  text:string; reviewable?:boolean
}
type Page = {
  source:{daemon_id:string; session_id:string; row:string; revision:string}
  cursor?:string; file_review?:boolean; materials:Item[]
}
type Selection = Partial<Record<string,string>>
export type DraftChange = 'source'|'revision'|'cursor'|'materials'|'files'|'unverifiable'

function identified(page:Page) {
  const s=page?.source
  return s && [s.daemon_id,s.session_id,s.row,s.revision].every(x=>typeof x==='string' && x.trim()) &&
    /^[1-9]\d{0,18}$/.test(s.row) && (s.row.length<19 || s.row<='9223372036854775807') &&
    Array.isArray(page.materials) && typeof page.cursor==='string' && !!page.cursor.trim()
}

function sameEvent(before:Page,after:Page,section:string,id:string){
  const find=(page:Page)=>page.materials.filter(m=>m?.event_id===id)
  const a=find(before),b=find(after)
  if(a.length!==1 || b.length!==1)return false
  const x=a[0],y=b[0]
  return x.section===section && y.section===section && typeof x.text==='string' && !!x.text.trim() && x.text===y.text &&
    x.turn_id===y.turn_id && x.request_id===y.request_id && x.reviewable===y.reviewable
}

// The cursor advances on our own create/check flow. Only a passive tab return
// compares it. This decision never authorizes sending or reuses a file preview.
export function draftChanges(before:Page,after:Page,selected:Selection,draft:Selection,
  attached:boolean,transition:'return'|'request'):DraftChange[]{
  if(!identified(before)||!identified(after))return ['unverifiable']
  const a=before.source,b=after.source
  if(a.row!==b.row || a.daemon_id!==b.daemon_id || a.session_id!==b.session_id)return ['source']
  const changes:DraftChange[]=[]
  if(a.revision!==b.revision)changes.push('revision')
  if(transition==='return' && before.cursor!==after.cursor)changes.push('cursor')
  if([selected,draft].some(entries=>Object.entries(entries).some(([section,id])=>
    !!id && id!=='manual' && !sameEvent(before,after,section,id))))changes.push('materials')
  if(attached && (before.file_review!==true || after.file_review!==true))changes.push('files')
  return changes
}
