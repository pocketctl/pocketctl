import { test, expect } from 'vitest'
import { parseMarkdownSegments } from '../markdownRenderer'
import { decorateFiles, filePath, pathHash, type SessionFile } from '../codexFiles'

const file: SessionFile = {
  name: '图.png',
  fileId: 'a'.repeat(64),
  pathHashes: [],
  turnId: 't',
  generation: 1,
  revision: 1,
  format: 'png',
  state: 'ready',
  previewUrl: '/api/v1/sessions/s/files/' + 'a'.repeat(64) + '/preview',
  size: 12,
}
test('relative and absolute local destinations, no path guessing, no image loads', async () => {
  expect(filePath('file:///Users/me/tmp/%E5%9B%BE.png')).toBe('/Users/me/tmp/图.png')
  expect(filePath('docs/../图.png')).toBeNull()
  expect(await pathHash('s', 'a.md')).toMatch(/^[0-9a-f]{64}$/)
  const text =
    '[dir](/tmp/) [src](./foo.go) [code](https://github.com/a/b/blob/main/x.ts) [guide](https://site.com/help) ![pic](./图.png) ![x](https://evil.test/a.png)'
  const html = parseMarkdownSegments(text, false, true)[0].html
  expect(html).not.toContain('<img')
  const render = (state: SessionFile['state']) =>
    decorateFiles(html, (p) => (p === '图.png' ? { ...file, state } : undefined), false)
  const ready = render('ready')
  expect(ready).toContain('图.png')
  expect(ready).toContain('https://site.com/help')
  expect(ready).not.toMatch(/evil.test|github.com|foo.go|\/tmp\//)
  expect(ready).toContain(file.previewUrl)
  for (const state of ['failed', 'uploading', 'removed'] as const)
    expect(render(state)).not.toContain(file.previewUrl)
  expect(render('failed')).toContain('button')
  expect(render('uploading')).toContain('上传中')
  expect(render('removed')).toContain('已清理')
})
test('plain text cannot inject private controls or navigation', () => {
  const html = parseMarkdownSegments(
    '[script](file:///tmp/x.js) [docs](report.md) ![bad](w.png) [open](vscode://editor/1)',
    false,
    true,
  )[0].html
  expect(decorateFiles(html, () => undefined, true)).not.toMatch(/href=|<img|<button/)
})

test('unresolved local links keep the label and basename without private controls or a directory', () => {
  const text =
    '[打开交互设计稿](/work/team/index.html) · [评审说明](/work/team/README.md) ![图](./screen.png) [code](a.ts)'
  const source = parseMarkdownSegments(text, false, true)[0].html
  const html = decorateFiles(source, () => undefined, false)
  expect(html).toContain('打开交互设计稿 · index.html')
  expect(html).toContain('评审说明 · README.md')
  expect(html.match(/暂无预览/g)).toHaveLength(3)
  expect(html).not.toMatch(/href=|data-file=|<img|<button|\/work\/|a\.ts/)
  expect(decorateFiles(source, () => undefined, true)).toContain('No preview available')
  expect(decorateFiles(source, () => file, false, true)).not.toMatch(/codex-file|暂无预览|href=|README\.md/)
  const ready = decorateFiles(source, (p) => (p === '/work/team/index.html' ? { ...file, name: 'index.html.png' } : undefined), false)
  expect(ready).toContain('index.html.png')
  expect(ready).toContain(file.previewUrl)
  expect(ready.match(/暂无预览/g)).toHaveLength(2)
})
