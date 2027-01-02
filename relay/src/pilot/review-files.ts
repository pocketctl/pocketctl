import {createHash,randomUUID} from 'node:crypto'
import {lstatSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
import {dirname,isAbsolute,join} from 'node:path'
import type pg from 'pg'
import {fileVersion,type FileSnapshot} from '../agent-integration/review-files.js'
import {authorize} from '../session-progress/history.js'
import {inspect,readSocket} from './host.js'
import {allowed,grant} from './policy.js'
import {localPilot} from './local-im.js'

import {reviewFileMarker as marker} from '../session-handoff/types.js'
export {marker}
export const sha=(text:string)=>createHash('sha256').update(text).digest('hex')
export type SampledFiles={snapshot:FileSnapshot,suffix:string,enrollment:string,generation:string}
type Packet={manifest:Omit<FileSnapshot,'version'>,version:string,text:string[]}
function privatePath(path:string,directory:boolean){
  const s=lstatSync(path)
  if(!isAbsolute(path)||realpathSync(path)!==path||s.uid!==process.getuid?.()||
    (directory?!s.isDirectory():!s.isFile())||(s.mode&0o777)!==(directory?0o700:0o600))throw Error('denied')
  return path
}
export function fileGrant(){
  const path=privatePath(process.env.POCKETCTL_PILOT_REVIEW_FILES!,false)
  privatePath(dirname(path),true)
  return sha(readFileSync(path,'utf8'))
}
export function verifyPacket(p:Packet){
  const {manifest,version,text}=p
  if(!manifest.head||fileVersion(manifest)!==version||!Array.isArray(text)||text.length!==manifest.files.length||
    text.some((s,i)=>typeof s!=='string'||Buffer.byteLength(s)!==manifest.files[i].bytes||sha(s)!==manifest.files[i].sha256))
    throw Error('changed')
  const suffix=marker+JSON.stringify({manifest,version,text})
  if(suffix.length>=32000)throw Error('overflow')
  return {snapshot:{...manifest,version},suffix}
}
export async function sampleFiles(db:pg.Pool|pg.PoolClient,user:number,
  endpoint:{daemon_id:string,session_id:string,row:string},preview=false):Promise<SampledFiles>{
  const {daemon_id:host,session_id:id,row}=endpoint
  const path=process.env.POCKETCTL_PILOT_INSPECT_SOCKET
  const revision=grant(user).revision
  const live=()=>localPilot()&&revision&&host===process.env.POCKETCTL_PILOT_DAEMON&&grant(user).revision===revision&&
    allowed(user,'review',host,'terminal')&&(!preview||(allowed(user,'handoff',host,'terminal')&&allowed(user,'message',host,'daemon')))
  if(!path||!live()||typeof row!=='string'||typeof id!=='string')throw Error('denied')
  const check=async()=>{
    const b=await authorize(db,user,id,host)
    if(!b||b.managed_by_team||String(b.id)!==row||b.source!=='terminal'||b.agent_type!=='codex'||!live())throw Error('denied')
  }
  await check()
  const r=await inspect(path,host,id)
  if(r.role!=='source'||r.source!=='terminal')throw Error('denied')
  const enrollment=fileGrant()
  const key=randomUUID()
  const dir=privatePath(process.env.POCKETCTL_PILOT_TICKETS!,true)
  writeFileSync(join(dir,key+'.workspace'),JSON.stringify({Op:'files',User:String(user),Revision:revision,
    Request:id,Row:row,Generation:r.generation,Digest:enrollment,Expires:Date.now()+5000}),{mode:0o600,flag:'wx'})
  const packet=verifyPacket(await readSocket<Packet>(path,'/review-files',key))
  await check()
  if(enrollment!==fileGrant())throw Error('changed')
  return {...packet,enrollment,generation:r.generation}
}
