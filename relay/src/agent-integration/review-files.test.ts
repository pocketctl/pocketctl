import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { assertFileVersion, fileVersion, projectReviewFiles, type FileRead } from './review-files.js'
import type { Authorization } from './review-notes.js'

const sha=(value:string)=>createHash('sha256').update(value).digest('hex')
const endpoint=(row:string)=>({row,daemon_id:'demo',session_id:'test-'+row,revision:'endpoint-'+row})
const auth:Authorization={userId:101,grant:'demo-g1',primary:'p1',reviewer:'r1',version:'r1',readOnly:true,
  record:{source:endpoint('4'),target:endpoint('6'),request_id:'review-test-01',preview_sha256:sha('sample'),
    mode:'review',operation:'deliver',phase:'accepted',refs:[]}}

function sample():FileRead {
  const body={directory:sha('sample-dir'),head:'1'.repeat(40),
    files:[{path:'src/demo.mjs',op:'add' as const,bytes:1,sha256:sha('1')}]}
  const original={...body,version:sha(JSON.stringify(body))}
  const {source,target,request_id,preview_sha256}=auth.record
  return {pin:{userId:101,grant:'demo-g1',primary:'p1',reviewer:'r1',source:{...source},target:{...target},
    request_id,preview_sha256:preview_sha256!,original},current:structuredClone(original),received_sha256:preview_sha256!}
}
const read=(input:FileRead,echo:string|null=sha('sample'))=>projectReviewFiles(auth,input,echo)

test('only the received preview binds a version, without inferring execution or approval',()=>{
  const input=sample()
  expect(read(input)).toMatchObject({status:'current',trustedPassed:false,receipt:'native_echo',
    independent_tests:'unverified',platform:'missing'})
  expect(JSON.stringify(read(input))).not.toMatch(/demo-g1|primary|reviewer|directory|preview_sha256|sha256|test-6/)
  expect(read(input,null)).toMatchObject({status:'unknown',reason:'receipt'})
  expect(read({...input,received_sha256:null}).status).toBe('unknown')
  expect(read({...input,current:null})).toMatchObject({status:'unknown',reason:'unavailable'})
  expect(()=>read(input,sha('changed'))).toThrow('changed')
  expect(()=>read({...input,received_sha256:sha('other')})).toThrow('changed')
})

test('unchanged HEAD cannot cover edits, deletes, scope replacement or a replacement checkout',()=>{
  for (const reason of ['content','directory','head','scope','delete']) {
    const r=sample(),current=r.current!
    const file=current.files[0]
    if (reason==='directory') current.directory=sha('other')
    if (reason==='head') current.head='a'.repeat(64)
    if (reason==='scope') file.path='new/other.ts'
    if (reason==='content') file.sha256=sha('2')
    if (reason==='delete') Object.assign(file,{op:'delete',bytes:0,sha256:sha('')})
    current.version=fileVersion(current)
    expect(()=>assertFileVersion(r.pin.original,current)).toThrow('changed')
    expect(read(r)).toMatchObject({status:'stale',reason:reason==='delete'?'content':reason})
    expect(JSON.stringify(read(r))).not.toContain('other.ts')
  }
  expect(()=>assertFileVersion(sample().pin.original,null)).toThrow('changed')
})

test('UTF8 path order, fixed property order and empty file semantics',()=>{
  const s=sample().current!
  s.head=null
  const deleted={path:'一',op:'delete' as const,bytes:0,sha256:sha('')}
  s.files.push(deleted,{...deleted,path:'😀',op:'modify'})
  const expected=sha(JSON.stringify({directory:s.directory,head:null,files:s.files}))
  s.files.reverse()
  expect(fileVersion(s)).toBe(expected)
  s.files[1].bytes=1
  expect(()=>fileVersion(s)).toThrow('changed')
})

test('deny malformed or ambiguous file metadata before returning the opinion',()=>{
  const invalid=[...['','/abs','../escape','a/..','a//b','a/./b','a\\b','C:/a','a\n','a/.git/index',
    '\ud800'].map(path=>({path})),{bytes:-1},{bytes:0},{op:'symlink'},{op:'delete'},
    {symlink:true},{sha256:'bad'},{raw:'private'}]
  for (const patch of invalid) {
    const s=sample().current!
    Object.assign(s.files[0],patch)
    expect(()=>fileVersion(s)).toThrow()
  }
  const snapshot=sample().current!
  snapshot.files.push(snapshot.files[0])
  expect(()=>fileVersion(snapshot)).toThrow()
  for (const patch of [{version:sha('different')},{directory:'/private'},{head:'short'},{files:[]}]) {
    const r=sample()
    Object.assign(r.pin.original,patch)
    expect(()=>read(r)).toThrow()
  }
})

test('account, grant, role generations, both endpoints and original request must agree',()=>{
  for (const patch of [{userId:2},{primary:'other'},{reviewer:'other'},{grant:'g2'},
      {request_id:'other'},{preview_sha256:sha('other')}]) {
    const r=sample()
    Object.assign(r.pin,patch)
    expect(()=>read(r)).toThrow()
  }
  for (const end of ['source','target'] as const)
    for (const field of ['daemon_id','row','session_id','revision'] as const) {
      const r=sample()
      r.pin[end][field]='other'
      expect(()=>read(r)).toThrow('changed')
    }
})
