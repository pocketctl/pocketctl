import {describe, expect, test} from 'vitest'
import {teamMessagePreview} from '../team/message-preview.js'
describe('public Team message previews', () => {
 test('uses a structured agent conclusion while leaving the source unchanged', () => {
  const chunks = ['{"action":"complete","summary":"已完成检查",', '"todo":', '[]}' ]
  const source = chunks.join('')
  expect(teamMessagePreview(source,'agent_message')).toBe('已完成检查')
  expect(source).toContain('"todo":[]}')
 })
 test('keeps fenced conclusions and ordinary whitespace-heavy text readable', () => {
  const space = ' '.repeat(16000)
  expect(teamMessagePreview('```json\n{"summary":"done"}'+space+'```','agent_message')).toBe('done')
  expect(teamMessagePreview('a'+space+'b','agent_message')).toBe('a b')
 })
 test('does not reinterpret member JSON or drop partial agent responses', () => {
  expect(teamMessagePreview('{"summary":"literal member content"}','member_message')).toBe('{"summary":"literal member content"}')
  expect(teamMessagePreview('Work in\nprogress','agent_message')).toBe('Work in progress')
  expect(teamMessagePreview(null,null)).toBeNull()
 })
})

test('Markdown tool input and output stay out of agent previews even before truncation',()=>{
 const tool='**🛠 A.BC Built-in Tool: webReader**\n\n**Input:**\n```json\n{"url":"PRIVATE"}\n```\n*waiting*\n**Output:**\n**webReader:** [{"result":"SECRET"}]\n'
 expect(teamMessagePreview(('intro'+tool).repeat(46)+'**总结**\n保留结论','agent_message')).toBe('**总结** 保留结论')
 const quoted=tool.replace('SECRET','**结论** SECRET')
 const fenced=tool+'```markdown\n**总结** SECRET\n```\n'
 for (const output of [quoted, fenced]) {
  expect(teamMessagePreview(output,'agent_message')).toBeNull()
  expect(teamMessagePreview(output+'**总结**\n正常答复','agent_message')).toBe('**总结** 正常答复')
 }
 expect(teamMessagePreview(tool,'agent_message')).toBeNull()
 expect(teamMessagePreview(tool,'member_message')).toContain('Built-in Tool:')
 expect(teamMessagePreview('Discuss Built-in Tool: in the answer','agent_message')).toBe('Discuss Built-in Tool: in the answer')
})
