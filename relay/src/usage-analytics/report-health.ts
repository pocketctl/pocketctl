import {Gauge} from 'prom-client'
import {registry} from '../metrics.js'

const gauge=(suffix:string,help:string)=>new Gauge({
 name:'pocketctl_usage_report_'+suffix,help,registers:[registry],
})
// The API also imports reports.ts. Only a running publisher should expose
// sweep metrics, and a worker restart in the same process must reuse them.
function registerGauges(){
 return {
  lag:gauge('lag_seconds','Largest known gap between target and latest all-host report in the last sweep'),
  missing:gauge('missing_accounts','Accounts with no retained all-host report in the last sweep'),
  pending:gauge('pending_versions','Missing or outdated host days observed in the last sweep'),
  streak:gauge('consecutive_failures','Longest current run of unsuccessful all-host publication attempts'),
  sampled:gauge('sweep_timestamp_seconds','Time the latest report sweep finished'),
 }
}
let gauges:ReturnType<typeof registerGauges>|undefined

// Keep owner keys only in worker memory. Emit one aggregate sample per full
// rotation so a later successful account cannot mask an earlier failure.
export function reportHealth(){
 let failures=new Map<number,number>()
 let next=new Map<number,number>()
 let maxLag=0, absent=0, gaps=0, longest=0
 return {
  observe(owner:number,target:Date,latest:Date|null,ready:boolean,versions:number) {
   if(ready)return
   gaps+=versions
   if(!latest)absent++
   else maxLag=Math.max(maxLag,(+target-Number(latest))/1000)
   const consecutive=(failures.get(owner)??0)+1
   next.set(owner,consecutive)
   longest=Math.max(longest,consecutive)
  },
  finish(){
   const {lag,missing,pending,streak,sampled}=gauges??=registerGauges()
   lag.set(maxLag)
   missing.set(absent)
   pending.set(gaps)
   streak.set(longest)
   sampled.set(Date.now()/1000)
   if(longest>=3 || maxLag>=7200)console.warn(JSON.stringify({
    event:'usage_report_delayed',max_lag_seconds:maxLag,missing_accounts:absent,
    pending_versions:gaps,consecutive_failures:longest,
   }))
   failures=next
   next=new Map()
   maxLag=absent=gaps=longest=0
  },
 }
}
