// Never log request identifiers, exception details, endpoint paths or content.
const known = new Set(['busy','offline','changed','expired','unavailable','denied',
  'remote_timeout','remote_revoked','remote_changed','remote_identity','remote_correlation',
  'remote_pin','unconfirmed','reconcile','timeout','disconnected','row_changed'])
export function reviewTrace(stage:string,start:number,error?:unknown){
  if(process.env.POCKETCTL_PILOT_TRACE!=='1')return
  const reason=error instanceof Error?error.message:''
  const result=error===undefined?'ok':known.has(reason)?reason:'rejected'
  console.info('[pilot-review]',JSON.stringify({at:Date.now(),stage,result,ms:Math.round(performance.now()-start)}))
}
export async function measured<T>(stage:string,work:()=>Promise<T>):Promise<T>{
  const start=performance.now()
  try{const value=await work();reviewTrace(stage,start,value===null?Error('denied'):undefined);return value}
  catch(error){reviewTrace(stage,start,error);throw error}
}
