import { test } from 'vitest'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { PersonalIM, groupDraft } from './im.js'
import { registerPersonalIM } from './routes.js'

function fixture() {
  const scope = { userId: 1, daemonId: 'host', sessionId: 'a', row: 'row1' }
  const sender = { tenant: 'local', openId: 'self' }
  const live = { ...scope, turn_id:'turn', event_id:'event', request_id:'request',
    itemId:'item', revision:1, state:'open' as const, expiresAt:null, title:'SECRET' }
  const sent: {href:string}[] = []
  const access = { now: 1, grant:'g', unknown:false, current:{...live} }
  const im = new PersonalIM({
    tenant:'local', enabled: () => true, now: () => access.now,
    exchange: code => code === 'proof' ? sender : null,
    grant: s => s.userId === 1 ? access.grant : null, latest: () => access.current,
    receive: async message => {
      sent.push(message)
      if (access.unknown) throw Error()
      return 'delivered'
    },
  })
  const state = im.begin(1)!
  assert.equal(im.bind(2,state,'proof'),false)
  assert.ok(im.bind(1,state,'proof'))
  assert.ok(im.subscribe(scope))
  return { im, access, live, sent, scope, sender, token: () => sent[0].href.split('/').pop()! }
}

test('authenticated return, no cross-account or stale target',async () => {
  const { im, live, access, sent, token } = fixture()
  const app = Fastify()
  registerPersonalIM(app,im,async token => ({ userId:Number(token) }))
  const open = (user?:number) => app.inject({ method:'POST', url:'/api/im/open',
    headers:user ? { authorization:'Bearer '+user } : {}, payload:{ userId:1, token:token() } })
  await Promise.all([im.notify(live),im.notify(live)])
  assert.equal(sent.length,1)
  assert.deepEqual(Object.keys(sent[0]).sort(),['href','kind','recipient'])
  assert.ok(!JSON.stringify(sent).includes('SECRET'))
  assert.equal((await open()).statusCode,401)
  assert.equal((await open(2)).statusCode,404)
  assert.equal((await open(1)).json().event_id,'event')
  access.current.revision++
  assert.equal((await open(1)).statusCode,404)
  assert.equal(await im.notify(live),'ignored')
  await app.close()
})

for (const cause of ['unsubscribe','unlink','revoke','expire']) test(cause,async () => {
  const {im,scope,live,access,token,sent} = fixture()
  assert.equal(await im.notify({...live,sessionId:'b'}),'ignored')
  await im.notify(live)
  if (cause==='unsubscribe') im.unsubscribe(scope)
  if (cause==='unlink') im.unlink(1)
  if (cause==='revoke') access.grant=''
  if (cause==='expire') access.now+=86_400_001
  assert.equal(im.open(1,token()),null)
  if (cause!=='expire') {
    access.current.revision++
    assert.equal(await im.notify(access.current),'ignored')
  }
  assert.equal(sent.length,1)
})

test('ambiguous receipt stops replay, private questions and editable selection only',async () => {
  const { im,scope,sender,live,access,sent } = fixture()
  access.unknown=true
  await im.notify(live)
  assert.equal(await im.notify(live),'result_unknown')
  assert.equal(sent.length,1)
  assert.equal(im.ask(sender,scope,'delivery'),'result_unknown')
  assert.equal(im.ask({...sender,openId:'other'},scope,'delivery'),null)
  assert.equal(im.ask(sender,scope,'approve'),null)
  const draft=groupDraft('selected')!
  draft.edit('edited')
  assert.equal(draft.confirm('selected',true),null)
  assert.equal(draft.confirm('edited',false),null)
  assert.deepEqual(draft.confirm('edited',true),{description:'edited'})
  assert.equal(draft.confirm('edited',true),null)
})

test('state allowlist',async () => {
  const {im,access,live,sent}=fixture()
  for (const state of ['snoozed','submitting','resolved','expired','result_unknown','completed','failed'] as const) {
    const event={...live,state,revision:++live.revision}
    Object.assign(access.current,event)
    await im.notify(event)
  }
  assert.deepEqual(sent.map(x=>Reflect.get(x,'kind')),['check','completed','failed'])
})
