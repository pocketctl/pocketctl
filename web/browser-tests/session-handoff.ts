import {createApp,h,ref} from 'vue'
import SessionActions from '../src/components/SessionActions.vue'
import {handoffKey} from '../src/services/sessionHandoff'
import {HandoffService, type Ports} from '../../relay/src/session-handoff/service'

const scenario=location.search.slice(1)
const source={userId:7,personal:true,observer:false,control:true,readOnlySandbox:false,
  row:'1',revision:'1',session_id:'alpha',daemon_id:'host',agent:'codex',title:'A',cwd:'/work/a',modes:['execute' as const]}
const target={...source,row:'2',session_id:'beta',title:'B',cwd:'/work/b',userId:scenario==='denied'?8:7}
const review={...source,row:'3',session_id:'gamma',agent:'claude-code',title:'C',cwd:'/work/c',readOnlySandbox:true,modes:['review' as const]}
const targets=[target,review]
const history:Awaited<ReturnType<Ports['history']>>=[]
const messages:string[]=[]
let policyRevision='original'
function renew(){
  policyRevision='renewed'
  for(const session of [source,...targets])Object.assign(session,{revision:'2',binding:'renewed'})
}
const receipt=(id:string,session_id:string)=>({type:'user_message_receipt',request_id:id,msg_id:id,turn_id:'native-fixture',session_id,daemon_id:'host',receipt_version:2,status:'accepted',evidence:'native_echo',verifiedEcho:true})
const service=new HandoffService({
  read:async()=>({source,targets,policyRevision,handoff:true,create:[{binding:policyRevision,id:'grant',agent:'codex',daemon_id:'host',cwd:'/work/d',modes:['execute'],readOnlySandbox:false}],
    materials:[{section:'goal',event_id:'12',text:'Review sample • private note'},
      {section:'done',event_id:'54',turn_id:'completed',text:'已完成🌊 • private answer'}]}),
  history:async()=>history.slice(),
  claim:async(_,r)=>{
    if(history.some(x=>x.request_id===r.request_id||['waiting','result_unknown'].includes(x.phase)))return false
    history.unshift(r);return true
  },
  save:async(_,old,r)=>{history[history.indexOf(old)]=r;return r},
  directory:async()=>scenario!=='directory',
  create:async(_,g,m,request_id)=>{
    targets.push(Object.assign({...target,row:'4',session_id:'delta',title:'D',cwd:g.cwd},{binding:policyRevision}))
    return {type:'session_created',daemon_id:g.daemon_id,session_id:'delta',request_id}
  },
  send:async(_,t,cmd)=>{
    messages.push(cmd.content)
    return scenario==='unknown'?{...receipt(cmd.msg_id,t.session_id),evidence:'write_unconfirmed'}:receipt(cmd.msg_id,t.session_id)
  },
  lookup:async(_,r)=>receipt(r.request_id,r.target!.session_id)
})
const current=ref('alpha')
const app=createApp({render:()=>h('main',[
  h('h2',current.value),current.value==='alpha'?h(SessionActions,{session:source}):
    h('button',{onClick:()=>current.value='alpha'},'Return to alpha'),
  h('output',String(messages.length))
])})
app.provide(handoffKey,{scope:'fixture',available:()=>scenario!=='off',catalog:s=>service.catalog(7,s),
  check:(s,id)=>service.check(7,s,id),submit:a=>service.submit(7,a),open:t=>{current.value=t.session_id}})
app.mount('#app')
Object.assign(window,{messages,renew,records:history})
