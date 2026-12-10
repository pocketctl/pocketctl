import {describe,expect,test} from 'vitest'
import { makeHistoryWindow, validateHistoryWindows } from '../history-window.js'

describe('authorized Web history windows', () => {
  const row = (id:number, replay_version='12') => ({id,replay_version,session_id:'s',logical_source_session_id:'s',user_id:7,body_storage:'hot'})
  test('checks all covered rows, membership and data versions without reopening bodies', async () => {
    const rows=[row(3),row(6),row(15)]
    const proof=makeHistoryWindow(rows,7,'s')!
    expect(proof).toMatchObject({first:3,last:15,count:3})
    const validate=(actual:unknown[])=>validateHistoryWindows({query:async()=>({rows:actual})} as any,7,'s',15,[proof])
    expect(await validate(rows)).toBe(true)
    expect(await validate([row(3),row(6,'13'),row(15)])).toBe(false)
    expect(await validate([row(3),row(15)])).toBe(false)
    expect(await validate([...rows,row(14)])).toBe(false)
    expect(makeHistoryWindow([{...row(3),body_storage:'cold'}],7,'s')).toBeUndefined()
    expect(makeHistoryWindow([{...row(3),user_id:8}],7,'s')).toBeUndefined()
    expect(makeHistoryWindow([{...row(3),logical_source_session_id:'old'}],7,'s')).toBeUndefined()
    expect(await validateHistoryWindows({query:()=>{throw Error('unexpected scan')}} as any,7,'s',16,[proof])).toBe(false)
  })
})
