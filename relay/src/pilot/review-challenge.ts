import {createHmac,timingSafeEqual} from 'node:crypto'
import {measured} from './review-trace.js'

export const challengeType='pilot_review_challenge_v2'
export const answerType='pilot_review_permit_v2'
type Entry={connections:string[],end:()=>void,receive:(msg:any)=>void}
type Input={id:string,source:string,target:string,expires:number,key:Buffer,payload:string,
  current:()=>boolean,issue:()=>void,consume:()=>Promise<boolean>,reply:(frame:object)=>void}

// Per Router, no persisted challenges. A sent frame remains uncertain even
// when its receipt is lost. Only a verified native receipt may resolve it.
export class ReviewChallenges {
  private pending=new Map<string,Entry>()
  disconnect(connection:string){
    for(const entry of this.pending.values())if(entry.connections.includes(connection))entry.end()
  }
  receive(connection:string,msg:any){
    const entry=this.pending.get(msg.request_id)
    if(entry && entry.connections[1]===connection)entry.receive(msg)
  }
  async start(p:Input){
    if(!p.current()||Date.now()>=p.expires||this.pending.has(p.id)||this.pending.size>=64)return false
    return new Promise<boolean>((resolve,reject)=>{
      let claimed=false
      const end=()=>{
        if(this.pending.get(p.id)!==entry)return
        clearTimeout(timer)
        this.pending.delete(p.id)
        resolve(true)
      }
      const valid=()=>this.pending.get(p.id)===entry && Date.now()<p.expires && p.current()
      const entry:Entry={connections:[p.source,p.target],end,receive:(msg)=>{
        const nonce=msg.pilot_probe,mac=msg.pilot_mac
        if(claimed||typeof nonce!=='string'||!/^[a-f0-9]{64}$/.test(nonce)||
          typeof mac!=='string'||!/^[a-f0-9]{64}$/.test(mac))return
        const sign=(domain:string)=>createHmac('sha256',p.key).update([domain,p.id,p.payload,nonce].join('\n')).digest()
        if(!timingSafeEqual(sign('consume'),Buffer.from(mac,'hex')))return
        claimed=true
        void measured('consume',async()=>{
          if(!valid()||!await p.consume()||!valid())throw Error('denied')
          p.reply({type:answerType,request_id:p.id,pilot_probe:nonce,pilot_mac:sign('permit').toString('hex')})
        }).catch(()=>{}).finally(end)
      }}
      const timer=setTimeout(end,Math.max(0,p.expires-Date.now()))
      this.pending.set(p.id,entry)
      try{p.issue()}catch(error){reject(error);end()}
    })
  }
}
