import type pg from 'pg'

type Phase='remove'|'lateRelease'|'acquisition'|'checkout'|'connect'|'queue'|'borrow'|'sql'|'transaction'
type Sample={at:number,pool:string,phase:Phase,ms:number,active:number,waiting:number,error:string|null,backlogAtStart?:number,idleAtStart?:number,totalAtStart?:number,limit?:number}
type Callback=(error:Error|null,...args:any[])=>void

// Explicit local diagnostics. No SQL, parameters, URL, client identifiers or
// exception messages escape. A bounded sink may never interfere with delivery.
export function observePool(pool:pg.Pool,name:string,sink:(event:Sample,start:number)=>void){
  const fresh=new WeakSet<pg.PoolClient>()
  const leases=new WeakMap<pg.PoolClient,number>()
  const now=()=>performance.now()
  function emit(phase:Phase,start:number,error?:unknown,initial?:Partial<Sample>){
    try {
      const code=(error as {code?:string})?.code
      sink({...initial,at:Date.now(),pool:name,phase,ms:Math.round((now()-start)*100)/100,
        active:pool.totalCount-pool.idleCount,waiting:pool.waitingCount,
        error:!error?null:code&&/^[A-Z0-9]{5}$/.test(code)?code:
          error instanceof Error && /timeout|timed out/i.test(error.message)?'timeout':'failed'},start)
    } catch { /* diagnostics are best effort */ }
  }
  pool.on('acquire',c=>leases.set(c,now()))
  pool.on('release',(err,c)=>{
    const start=leases.get(c)
    // A queued borrow may expire while pg-pool finishes opening a socket.
    // The driver then acquires and releases it without delivering it to the
    // caller. Its next checkout is reuse, not a new connection attempt.
    const undelivered=fresh.delete(c)
    if(start!==undefined)emit(undelivered?'lateRelease':'borrow',start,err)
    leases.delete(c)
  })
  pool.on('remove',()=>emit('remove',now()))
  pool.on('connect',client=>{
    fresh.add(client)
    const query=client.query.bind(client) as (...args:any[])=>any
    let begin:number|undefined
    client.query=((...args:any[])=>{
      const at=now()
      const verb=(typeof args[0]==='string'?args[0]:args[0]?.text)?.match?.(/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i)?.[1].toUpperCase()
      const finish=(err?:unknown)=>{
        emit('sql',at,err)
        if(verb==='BEGIN'&&!err)begin=at
        if(begin!==undefined&&(verb==='COMMIT'||verb==='ROLLBACK')){
          emit('transaction',begin,err)
          begin=undefined
        }
      }
      return timed(query,args,finish)
    }) as typeof client.query
  })
  const connect=pool.connect.bind(pool)
  pool.connect=((...args:any[])=>{
    const at=now()
    const initial={backlogAtStart:pool.waitingCount,idleAtStart:pool.idleCount,
      totalAtStart:pool.totalCount,limit:pool.options.max}
    return timed(connect,args,(err,client)=>{
      // Actual creation events classify successful borrows. On failure use
      // only the driver's distinct deadlines; final queue depth is ambiguous.
      const phase:Phase=client ? (fresh.delete(client)?'connect':'checkout') :
        err instanceof Error && err.message==='timeout exceeded when trying to connect'?'queue':
        err instanceof Error && err.message==='Connection terminated due to connection timeout'?'connect':'acquisition'
      emit(phase,at,err,initial)
    })
  }) as typeof pool.connect
  return pool
}

// Preserve both node-postgres overloads, including the release callback.
function timed(fn:(...args:any[])=>any,args:any[],finish:(err?:unknown,client?:any)=>void){
  const cb=args.at(-1)
  if(typeof cb==='function')args[args.length-1]=function(this:unknown,...values:any[]){
    finish(values[0],values[1])
    return (cb as Callback).apply(this,values as [Error,...any[]])
  }
  try {
    const result=fn(...args)
    if(typeof cb!=='function'&&result?.then)result.then((value:any)=>finish(undefined,value),finish)
    return result
  }catch(err){finish(err);throw err}
}

export function pilotPoolTrace(pool:pg.Pool,name:string,enabled:boolean){
  if(!enabled)return pool
  let remaining=20000,exceptional=500,previous=performance.now(),lag=0
  // Only keep the last 32 intervals. The latest tick may look healthy
  // after a stall earlier in the same acquisition. Clip late intervals
  // to the borrow window, including a still-overdue timer at completion.
  const ticks:{due:number,end:number}[]=[]
  let coveredSince=previous
  function acquisitionPeak(start:number,end:number){
    if(start<coveredSince)return null
    let peak=Math.max(0,end-Math.max(previous+100,start))
    for(let i=ticks.length-1;i>=0 && ticks[i].end>start;i--){
      peak=Math.max(peak,ticks[i].end-Math.max(start,ticks[i].due))
    }
    return Math.round(peak)
  }
  // Include scheduler delay near timeouts, independently of pg queue depth.
  // Retain a small error/slow-operation reserve even after the normal cap.
  const timer=setInterval(()=>{
    if(pool.ended){ clearInterval(timer);return }
    const now=performance.now()
    lag=Math.max(0,Math.round(now-previous-100))
    ticks.push({due:previous+100,end:now})
    if(ticks.length>32)coveredSince=ticks.shift()!.end
    previous=now
  },100)
  timer.unref()

  return observePool(pool,name,(e,start)=>{
    if(remaining>0)remaining--
    else if(exceptional>0&&(e.error||e.ms>=100))exceptional--
    else return
    const end=performance.now()
    const delay=Math.max(lag,Math.round(end-previous-100))
    const acquisitionLoopPeakMs=e.totalAtStart===undefined?undefined:acquisitionPeak(start,end)
    console.info('[pilot-pool]',JSON.stringify({...e,loopDelayMs:delay,acquisitionLoopPeakMs}))
  })
}
