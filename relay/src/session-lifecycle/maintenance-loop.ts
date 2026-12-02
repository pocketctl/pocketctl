/** An independent non-overlapping pass. stop() drains only this task; no
 * outstanding remote object request can prevent a different task ticking. */
export function maintenanceLoop(work:()=>Promise<void>,delay:()=>number,onError:(error:unknown)=>void){
  let active=false,current:Promise<void>|undefined,timer:ReturnType<typeof setTimeout>|undefined
  const once=()=>{
    if(!current)current=work().finally(()=>{current=undefined})
    return current
  }
  const tick=()=>{
    if(!active)return
    void once().catch(onError).finally(()=>{
      if(active){timer=setTimeout(tick,Math.max(1,delay()));timer.unref?.()}
    })
  }
  return {
    once,
    start(){if(!active){active=true;tick()}},
    async stop(){active=false;clearTimeout(timer);await current?.catch(onError)},
  }
}
