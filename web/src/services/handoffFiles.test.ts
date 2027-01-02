import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { verifyFilePreview, reviewContent } from './handoffFiles'

const sha=(s:string)=>createHash('sha256').update(s).digest('hex')
function sample(text=['中文🌊\r\n<script> & " \\','']){
  const files=text.map((s,i)=>({path:i?'旧.txt':'a<&>.ts',op:i?'delete':'add',bytes:new TextEncoder().encode(s).length,sha256:sha(s)}))
  const manifest={directory:sha('repo'),head:'a'.repeat(40),files}
  const version=sha(JSON.stringify(manifest))
  return {snapshot:{...manifest,version},suffix:'\n\n[pocketctl-reviewed-files-v1]\n'+JSON.stringify({manifest,version,text})}
}
test('preserves UTF-8, CRLF, empty deletion, original suffix and JS length',async()=>{
  const packet=sample(),p=await verifyFilePreview(packet)
  expect(p.text[0]).toContain('<script>')
  expect(p.total).toBeGreaterThan(p.text[0].length)
  const body='x'.repeat(32000-p.suffix.length)
  expect(reviewContent(body,p)).toBe(body+packet.suffix)
  expect(()=>reviewContent(body+'x',p)).toThrow('overflow')
  expect(()=>reviewContent('  ',p)).toThrow()
  expect(()=>reviewContent('extra'+p.suffix,p)).toThrow()
})
test('rejects altered content, identity, trailing bytes, missing or oversized files',async()=>{
  const p=sample()
  for(const bad of [{},sample([]),sample(['中'.repeat(6667)]),sample(['ok','deleted']),
    {...p,suffix:p.suffix+' '},{...p,suffix:p.suffix.replace('中文','华文')},
    {...p,snapshot:{...p.snapshot,version:'1'.repeat(64)}},{...p,suffix:p.suffix.replace('旧.txt','../bad')}])
    await expect(verifyFilePreview(bad)).rejects.toThrow()
})
test('checks combined bytes, count and repeated paths even for self-consistent digests',async()=>{
  const group=(texts:string[],duplicate=false)=>{
    const files=texts.map((s,i)=>({path:duplicate?'f':'f'+i,op:'modify',bytes:Buffer.byteLength(s),sha256:sha(s)}))
    const manifest={directory:sha('repo'),head:'a'.repeat(40),files}
    const version=sha(JSON.stringify(manifest))
    return {snapshot:{...manifest,version},suffix:'\n\n[pocketctl-reviewed-files-v1]\n'+JSON.stringify({manifest,version,text:texts})}
  }
  expect((await verifyFilePreview(group(['中'.repeat(4000),'x'.repeat(12000)]))).total).toBe(24000)
  await expect(verifyFilePreview(group(['中'.repeat(4000),'x'.repeat(12001)]))).rejects.toThrow('overflow')
  await expect(verifyFilePreview(group(Array(9).fill('')))).rejects.toThrow('overflow')
  await expect(verifyFilePreview(group(['a','b'],true))).rejects.toThrow('changed')
})
