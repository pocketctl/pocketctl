import type { FilePreview, ReviewFile } from '../types/sessionHandoff'

const marker='\n\n[pocketctl-reviewed-files-v1]\n'
const utf8=new TextEncoder()
const hex=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
const exact=(o:unknown,keys:string[])=>!!o && typeof o==='object' &&
  Object.keys(o).length===keys.length && keys.every(k=>Object.prototype.hasOwnProperty.call(o,k))
function check(ok:unknown,reason='changed'):asserts ok {
  if(!ok)throw Error(reason)
}
async function sha(text:string){
  const digest=await crypto.subtle.digest('SHA-256',utf8.encode(text))
  return Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('')
}
function compare(a:ReviewFile,b:ReviewFile){
  const x=utf8.encode(a.path),y=utf8.encode(b.path)
  for(let i=0;i<Math.min(x.length,y.length);i++)if(x[i]!==y[i])return x[i]-y[i]
  return x.length-y.length
}
function validString(s:unknown):s is string{
  return typeof s==='string' && new TextDecoder('utf-8',{ignoreBOM:true}).decode(utf8.encode(s))===s
}

// Verify the host's packet against the separate snapshot. Only a copy used
// for the canonical digest is sorted. The bytes sent always come from suffix.
export async function verifyFilePreview(value:unknown):Promise<FilePreview>{
  const {snapshot,suffix}=(value??{}) as FilePreview
  check(exact(snapshot,['directory','head','files','version']))
  const {directory,head,files,version}=snapshot
  check(hex(directory) && hex(version) && typeof head==='string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))
  check(Array.isArray(files) && files.length && typeof suffix==='string' && suffix.startsWith(marker))
  check(files.length<=8 && suffix.length<32000,'overflow')
  let packet
  try{packet=JSON.parse(suffix.slice(marker.length))}catch{throw Error('changed')}
  check(exact(packet,['manifest','version','text']) && suffix===marker+JSON.stringify(packet))
  const {manifest,text}=packet
  check(exact(manifest,['directory','head','files']) && manifest.head===head && manifest.directory===directory &&
    packet.version===version && Array.isArray(text) && text.length===files.length &&
    Array.isArray(manifest.files) && manifest.files.length===files.length)
  let total=0
  const paths=new Set<string>()
  const canonical=files.map((file,i)=>{
    const keys=['path','op','bytes','sha256'] as const
    const entry=manifest.files[i]
    check(exact(file,[...keys]) && exact(entry,[...keys]) && keys.every(k=>entry[k]===file[k]))
    const {path,op,bytes,sha256}=file
    check(validString(path) && !/[\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path) &&
      path.split('/').every(p=>p && p!=='.' && p!=='..' && p.toLowerCase()!=='.git') && !paths.has(path))
    paths.add(path)
    check(['add','modify','delete','unchanged'].includes(op) && hex(sha256) && validString(text[i]) &&
      bytes===utf8.encode(text[i]).length && (op!=='delete'||bytes===0))
    total+=bytes
    check(bytes<=20000 && total<=24000,'overflow')
    return {path,op,bytes,sha256}
  })
  await Promise.all(canonical.map(async(f,i)=>check(await sha(text[i])===f.sha256)))
  check(await sha(JSON.stringify({directory,head,files:[...canonical].sort(compare)}))===version)
  return {snapshot:{directory,head,version,files:canonical},suffix,text,total}
}

export function reviewContent(body:string,preview:FilePreview){
  check(body.trim() && !body.includes(marker) && validString(body))
  check(body.length+preview.suffix.length<=32000,'overflow')
  return body+preview.suffix
}
