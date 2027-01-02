import {describe,it,expect} from 'vitest'
import {workspaceInput} from './workspace-host.js'

describe('local workspace RPC',()=>{
 const selection={workspace_id:'w',snapshot_id:'s',request_id:'r',invocation_id:'skill:1',repository_id:'api'}
 const fingerprint='a'.repeat(64)
 it('allows only explicit selection and confirmation',()=>{
   expect(workspaceInput('confirm',{selection,fingerprint},'w')).toBe(true)
   expect(workspaceInput('confirm',{selection},'w')).toBe(false)
   expect(workspaceInput('confirm',{selection,fingerprint},'other')).toBe(false)
   expect(workspaceInput('preview',{selection:{...selection,path:'/tmp'}},'w')).toBe(false)
   expect(workspaceInput('preview',{selection,user:1},'w')).toBe(false)
   expect(workspaceInput('run',{workspace_id:'w'},'w')).toBe(false)
 })
 it('limits recovery to an original id',()=>{
   expect(workspaceInput('read',{workspace_id:'w',request_id:'r'},'w')).toBe(true)
   expect(workspaceInput('read',{workspace_id:'w'},'w')).toBe(false)
   expect(workspaceInput('read',{workspace_id:'w',request_id:'r',selection},'w')).toBe(false)
   expect(workspaceInput('list',{daemon_id:'a'},'w')).toBe(false)
 })
})
