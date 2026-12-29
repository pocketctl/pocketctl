import { createHash } from 'node:crypto'

// Served as a fixed same-origin asset. No token, markup or event data is
// interpolated into executable code. Only the server renderer produces HTML.
export const readerScript = String.raw`
(async () => {
  const owner = document.querySelector('#owner-check')
  const accountRead = (page,detail) => fetch('/api/auth/share-view', {
    method:'POST', credentials:'same-origin', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({token:location.pathname.split('/').pop(),page,detail})
  })
  if (owner) {
    try {
      const response = await accountRead()
      if (response.status === 404) return
      if (!response.ok) throw Error()
      const main = new DOMParser().parseFromString(await response.text(),'text/html').querySelector('main')
      if (!main) throw Error()
      owner.closest('main').replaceWith(main)
    } catch {
      owner.querySelector('p').textContent = '暂时无法加载，请刷新重试。'
      return
    }
  }
  const feed = document.querySelector('#feed')
  if (!feed) return
  const more = document.querySelector('#more')
  const status = document.querySelector('#progress')
  const maxRequests = 8
  // A scan can return only a continuation. Never count it as a visible
  // page, including when the opening HTML has no visible records yet.
  let next = feed.firstElementChild.dataset.next
  if (!feed.firstElementChild.childElementCount) feed.replaceChildren()
  let busy = false
  let stopped = false
  let automatic = true
  let scrollY = window.scrollY

  function needsContent() {
    return !feed.childElementCount || document.scrollingElement.scrollHeight <= innerHeight
  }
  function update() {
    more.hidden = !next
    more.disabled = busy
    if (busy) return
    if (!next) status.textContent = feed.childElementCount ? '已读至本次记录末尾' : '暂无可显示的会话内容'
    else status.textContent = needsContent() ? '点击「加载更多」继续阅读' : '向下滚动继续阅读'
  }
  async function request(cursor, detail) {
    const url = new URL(location.pathname, location.origin)
    url.searchParams.set('page', cursor)
    if (detail) url.searchParams.set('detail', detail)
    const response = owner ? await accountRead(cursor,detail) : await fetch(url, {credentials:'omit', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer'})
    if (response.status === 404) {
      stopped = true
      status.textContent = '分享链接已不可用，无法继续读取。'
      more.hidden = true
    }
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw Error()
    const {html} = await response.json()
    if (typeof html !== 'string' || stopped) throw Error()
    const template = document.createElement('template')
    template.innerHTML = html
    return template.content
  }
  async function load() {
    if (busy || stopped || !next) return
    busy = true
    update()
    status.textContent = '正在加载会话内容…'
    try {
      // Bound each burst even when all remaining records are private.
      for (let i = 0; next && i < maxRequests; i++) {
        const content = await request(next)
        const page = content.firstElementChild
        if (!page || page.dataset.cursor !== next || page.dataset.next === next) throw Error()
        next = page.dataset.next
        if (!page.childElementCount) continue
        // Keep earlier pages in this document so scrolling back needs no request.
        feed.append(page)
        if (!needsContent()) break
      }
      busy = false
      automatic = true
      update()
    } catch {
      busy = false
      automatic = false
      if (stopped) return
      update()
      status.textContent = '暂时无法加载，请重试。'
    }
  }
  more.onclick = load
  window.addEventListener('scroll', () => {
    const down = window.scrollY > scrollY
    scrollY = window.scrollY
    if (automatic && down && !more.hidden && more.getBoundingClientRect().top < innerHeight + 320) load()
  }, {passive:true})

  async function expand(box) {
    const target = box.querySelector('.lazy')
    if (!box.open || !target || target.dataset.busy) return
    target.dataset.busy = '1'
    target.textContent = '正在加载…'
    try {
      const content = await request(box.closest('.feed-page').dataset.cursor, box.dataset.detail)
      if (box.isConnected && box.open) target.replaceChildren(content)
    } catch {
      target.textContent = stopped ? '分享链接已不可用。' : '暂时无法加载。'
      if (!stopped) {
        const retry = document.createElement('button')
        retry.textContent = '重试'
        retry.onclick = () => expand(box)
        target.append(retry)
      }
    } finally {
      delete target.dataset.busy
    }
  }
  feed.addEventListener('toggle', event => {
    const box = event.target
    if (!box.dataset.detail) return
    if (!box.open) box.querySelector('.lazy').replaceChildren()
    else if (!stopped) expand(box)
    else box.querySelector('.lazy').textContent = '分享链接已不可用。'
  }, true)
  update()
  if (next && needsContent()) load()
})()
`
export const readerIntegrity = 'sha256-' + createHash('sha256').update(readerScript).digest('base64')
