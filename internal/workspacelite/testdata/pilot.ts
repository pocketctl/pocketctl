import {createApp} from 'vue'
import Workspace from './src/workspace/WorkspaceLite.vue'
async function api(op:string,data={}) {
 const res=await fetch('/fixture/'+op,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
 if(!res.ok)throw Error(op)
 return res.json()
}
const client={
 list:()=>api('list'), check:(workspace_id:string)=>api('check',{workspace_id}),
 history:(workspace_id:string)=>api('history',{workspace_id}),
 skills:(workspace_id:string)=>api('skills',{workspace_id}),
 preview:(q:object)=>api('preview',q),
 confirm:(q:object,fingerprint:string)=>api('confirm',{...q,fingerprint}),
 read:(workspace_id:string,request_id:string)=>api('read',{workspace_id,request_id}),
 openSession:async(b:any)=>{await api('check',b);location.hash='/session/'+b.session_id}
}
createApp(Workspace,{client,lang:location.search.includes('en')?'en':'zh'}).mount('#app')
