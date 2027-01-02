import {spawn} from 'node:child_process'
import {writeFileSync,mkdtempSync} from 'node:fs'
import {once} from 'node:events'
const browser=spawn(process.env.CHROME,['--remote-debugging-port=20951','--disable-background-networking','--no-first-run','--user-data-dir='+mkdtempSync('chrome-'),'about:blank'])
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
try{
 const wsURL=await new Promise(resolve=>browser.stderr.on('data',buf=>{let match=String(buf).match(/ws:\/\/[^\s]+/);if(match)resolve(match[0])}))
 const tabs=await(await fetch('http://'+new URL(wsURL).host+'/json/list')).json()
 const ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl)
 await once(ws,'open')
 let id=0,handlers=new Map()
 ws.onmessage=({data})=>{const m=JSON.parse(data);if(m.id) handlers.get(m.id)(m.result);if(m.method==='Runtime.exceptionThrown') console.log(m.params.exceptionDetails.exception.description)}
 const send=(method,params={})=>new Promise(resolve=>{handlers.set(++id,resolve);ws.send(JSON.stringify({method,params,id}))})
 const evaluate=async expression=>(await send('Runtime.evaluate',{expression,returnByValue:true})).result.value
 async function wait(expr){
 for(let i=0;i<600;i++){if(await evaluate(expr))return;await sleep(250)}
 throw Error(expr+' '+await evaluate('document.body.innerText'))
 }
 await send('Runtime.enable')
 for (const width of [1280,390]){
 const mobile=width===390
 await send('Emulation.setDeviceMetricsOverride',{width,height:900,mobile,deviceScaleFactor:1})
 await send('Page.navigate',{url:process.argv[2]+(mobile?'/?en':'/?zh')})
 const idle='document.querySelector("fieldset:not(:disabled)")'
 await wait(idle+' && document.querySelectorAll("select").length===3 && location.search==="'+(mobile?'?en':'?zh')+'"')
 const click=async pattern=>{const expr='[...document.querySelectorAll("button")].find(b=>/'+pattern+'/.test(b.innerText)&&!b.disabled)';await wait('!!('+expr+')');await evaluate('('+expr+').click()')}
 await evaluate('for(let [i,k] of [[1,1],[2,1]]){const s=document.querySelectorAll("select")[i];s.selectedIndex=k;s.dispatchEvent(new Event("change"))}')
 await click('预览|Preview')
 await wait('document.body.innerText.includes("feature/inventory-ui") && document.body.innerText.includes("'+(mobile?'Read scope':'读取范围')+'")')
 await click('确认调用|Confirm request')
 await wait('document.body.innerText.includes("'+(mobile?'Requested':'已发送')+'")')
 await click('回读|Check ·')
 await wait('document.body.innerText.includes("'+(mobile?'Local Git observation':'本机 Git 实查')+'")')
 if(await evaluate('document.body.innerText.includes("pipeline-42")'))throw Error('invented platform')
 if(await evaluate('document.querySelectorAll("select")[1].value!=="web"'))throw Error('wrong target')
 await click('进入主会话|Open main')
 await wait('location.hash==="#/session/main-a"')
 const text=await evaluate('document.body.innerText')
 if(await evaluate('document.documentElement.scrollWidth>innerWidth')||!text.includes('api')||!text.includes('web'))throw Error('layout')
 writeFileSync(width+'.txt',text)
 const {data}=await send('Page.captureScreenshot',{captureBeyondViewport:true})
 writeFileSync(width+'.png',Buffer.from(data,'base64'))
 const original=await evaluate('document.querySelector("[role=status]").innerText.match(/[0-9a-f-]{36}/)[0]')
 await send('Page.reload',{ignoreCache:true})
 await wait('document.querySelector("fieldset:not(:disabled)") && !document.querySelector("[role=status]") && document.body.innerText.includes("'+original+'")')
 await click('回读|Check ·')
 await wait('document.body.innerText.includes("' + (mobile?'Local Git observation':'本机 Git 实查') + '") && document.querySelector("[role=status]").innerText.includes("'+original+'")')
 console.log(width,'reload and read original PASS')
 console.log(width,'both repos, preview, confirm, host evidence, session hash, no overflow PASS')
 }
 ws.close()
} finally{browser.kill()}
