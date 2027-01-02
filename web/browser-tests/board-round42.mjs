// Run in an isolated build with playwright-core, a local Chromium and E's v1 public sample.
// node board-round42.mjs sample.json site chromium-executable
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const [input, site, executablePath] = process.argv.slice(2)
const { cases } = JSON.parse(readFileSync(input, 'utf8'))
const { source, target, grant, userId, request_id } = cases[0].files.pin
assert.equal(userId, 101)
const port = process.env.BOARD_R43_FIXTURE === '1' ? 21470 : 21251
const origin = 'http://127.0.0.1:' + port
const at = (n) => new Date(Date.UTC(2026, 11, 30, 0, 0, n)).toISOString()
const sessions = [source, target].map((s, i) => ({
  ...s,
  id: s.row,
  user_id: userId,
  title: i ? 'Reviewer' : 'Primary',
  status: 'idle',
  agent_type: 'codex',
  last_activity_at: at(35 - i),
}))
function fixture(name, path) {
  const item = cases.find((c) => c.name === name)
  if (!item) return
  if (path === '/grant')
    return item.timing
      ? {
          userId,
          revision: grant,
          allow: ['board.read'],
          hosts: [source.daemon_id],
          teams: [],
          personal: true,
        }
      : null
  if (!item.timing) return
  if (path.endsWith('session-projects')) return { projects: [] }
  if (path.endsWith('organized-sessions')) return { sessions }
  if (path.endsWith('/summary')) return sessions.find((s) => path.includes('/' + s.session_id + '/'))
  if (path.endsWith('/items')) return { items: [], capabilities: { enabled: true, mode: 'on' } }
  if (path === '/links') {
    const base = {
      userId,
      source,
      target,
      mode: 'review',
      phase: 'accepted',
      revision: grant,
      native_received: true,
      opinion: 'confirmed',
    }
    return [
      { ...base, request_id: 'material', review_scope: 'material_only' },
      { ...base, request_id: 'previous-files', review_scope: 'files', file_status: 'stale' },
      {
        ...base,
        request_id,
        review_scope: 'files',
        file_status: { complete: 'current', missing: 'unknown', stale: 'stale' }[name],
      },
    ]
  }
  if (path.startsWith('/timing/')) {
    const main = path.endsWith('/' + source.session_id)
    const base = main
      ? item.timing
      : {
          ...target,
          userId,
          samples: 1,
          tools: null,
          partial: true,
          tokens: { total: 7, input: 5, output: 2, cacheRead: 0, cacheCreate: 0 },
        }
    return {
      ...base,
      truncated: false,
      waits: [],
      tool_outcomes: main ? { success: 1, failure: 1, unknown: 0 } : null,
      turns: [
        {
          turn_id: main ? 'work' : 'read',
          state: 'completed',
          event_id: main ? '17' : '31',
          start: at(0),
          end: at(main ? 11 : 3),
        },
      ],
    }
  }
}
let requests = 0
const rejected = []
const server = createServer((req, res) => {
  const path = new URL(req.url, origin).pathname
  res.setHeader('Cache-Control', 'no-store')
  if (req.method === 'GET') {
    if (/^\/(browser-tests\/board\.html|assets\/[a-zA-Z0-9._-]+)$/.test(path)) {
      const type = path.endsWith('html')
        ? 'text/html'
        : path.endsWith('.css')
          ? 'text/css'
          : 'text/javascript'
      return res.writeHead(200, { 'Content-Type': type }).end(readFileSync(join(site, path)))
    }
    const m = path.match(/^\/fixture\/(\w+)(\/.*)$/)
    if (m) {
      requests++
      const data = fixture(m[1], m[2])
      if (data !== undefined)
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    }
  }
  rejected.push(path)
  res.writeHead(404).end()
})
await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
let browser
try {
  browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--disable-background-networking'],
  })
  const ctx = await browser.newContext()
  await ctx.route('**/*', (route) => {
    const req = route.request()
    if (
      req.method() !== 'GET' ||
      !req.url().startsWith(origin + '/') ||
      req.headers().authorization ||
      req.headers().cookie
    ) {
      rejected.push(req.method())
      return route.abort()
    }
    return route.continue()
  })
  const tests = []
  for (const width of [1280, 390]) {
    const page = await ctx.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', (e) => rejected.push(e.message))
    await page.setViewportSize({ width, height: 900 })
    const main = page.locator('.summary').filter({ hasText: 'Primary' })
    const detail = page.locator('.detail')
    const missing = /没有可归属|No attributable/
    const check = async (pattern) => {
      await main.waitFor()
      if ((await main.getAttribute('aria-expanded')) !== 'true') await main.click()
      const current = detail.locator('[data-review-request]').filter({ hasText: request_id })
      const historical = detail.locator('[data-review-request="previous-files"]')
      await historical.getByText(/历史意见|Historical review/).waitFor()
      if (pattern === missing) {
        await detail.getByText(pattern).first().waitFor()
        await current.getByText(/缺少当前版本|Current version or receipt/).waitFor()
      } else await current.getByText(pattern).waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    const valid = /与交付版本一致|Matches the delivered version/
    const refresh = async () => {
      await page.locator('header button').click()
      await check(valid)
    }
    const start = requests
    await page.goto(origin + '/browser-tests/board.html?round42' + (width === 390 ? '&en' : ''))
    await check(valid)
    const text = await detail.innerText()
    for (const pattern of [
      /Token 100/,
      /11 s/,
      /材料|Submitted material/,
      /意见已读|Opinion read/,
      /工具失败 1|Tool failures 1/,
      /缓存读取 10|Cache read 10/,
      /技术决定未提供|No technical decision supplied/,
    ])
      assert.match(text, pattern)
    assert.match(await page.locator('.summary').filter({ hasText: 'Reviewer' }).innerText(), /Token 7/)
    console.log(width, 'initial', requests - start)
    await page.screenshot({ path: 'board-' + width + '.png', fullPage: true })
    for (const [name, pattern] of [
      ['missing', missing],
      ['stale', /历史意见|Historical review/],
      ['complete', valid],
    ]) {
      await page.getByRole('button', { name, exact: true }).click()
      await check(pattern)
      if (name === 'missing') assert.doesNotMatch(await detail.innerText(), /Token 100/)
    }
    for (const [button, id, row] of [
      [detail.getByRole('button', { name: new RegExp(request_id) }), 'test-6', '6'],
      [page.locator('.links button').first(), 'test-4', '4'],
    ]) {
      await button.press('Enter')
      await page.locator('#return').waitFor()
      assert.ok(page.url().includes('/session/' + id + '?row=' + row + '&daemon_id=demo'))
      await page.locator('#return').click()
      await check(valid)
    }
    await refresh()
    await page.getByRole('button', { name: 'revoked', exact: true }).click()
    await main.waitFor({ state: 'hidden' })
    await page
      .getByText(/无权限或功能未开放|Access denied or feature unavailable/)
      .first()
      .waitFor()
    assert.doesNotMatch(await page.locator('body').innerText(), /test-6|Primary|Token 100/)
    await page.getByRole('button', { name: 'complete', exact: true }).click()
    await check(valid)
    tests.push(refresh)
    console.log(width, 'refresh, review, origin, revocation, restoration OK')
  }
  const before = requests
  await Promise.all(tests.map((fn) => fn()))
  console.log('dual', requests - before, 'unexpected', rejected)
  assert.deepEqual(rejected, [])
} finally {
  await browser?.close()
  server.close()
}
