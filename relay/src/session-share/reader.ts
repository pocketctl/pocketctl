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
  const older = document.querySelector('#older')
  const more = document.querySelector('#more')
  const status = document.querySelector('#progress')
  const pages = [feed.firstElementChild.dataset.cursor]
  let first = 0
  let busy = false
  let stopped = false
  let automatic = true
  let scrollY = window.scrollY

  function update() {
    older.hidden = first === 0
    more.hidden = !feed.lastElementChild.dataset.next
    more.disabled = older.disabled = busy
    if (!busy) status.textContent = more.hidden ? '已读至本次记录末尾' : '向下滚动继续阅读'
  }
  async function request(cursor, detail) {
    const url = new URL(location.pathname, location.origin)
    url.searchParams.set('page', cursor)
    if (detail) url.searchParams.set('detail', detail)
    const response = owner ? await accountRead(cursor,detail) : await fetch(url, {credentials:'omit', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer'})
    if (response.status === 404) {
      stopped = true
      status.textContent = '分享链接已不可用，无法继续读取。'
      more.hidden = older.hidden = true
    }
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw Error()
    const {html} = await response.json()
    if (typeof html !== 'string' || stopped) throw Error()
    const template = document.createElement('template')
    template.innerHTML = html
    return template.content
  }
  async function load(back) {
    if (busy || stopped) return
    const path = back ? pages[first - 1] : feed.lastElementChild.dataset.next
    if (!path) return
    busy = true
    update()
    status.textContent = '正在加载会话内容…'
    try {
      const content = await request(path)
      const page = content.firstElementChild
      if (!page || page.dataset.cursor !== path) throw Error()
      // Keep a small DOM window. Only signed positions survive eviction.
      const anchor = back ? feed.firstElementChild : feed.lastElementChild
      const before = anchor.getBoundingClientRect().top
      if (back) {
        first--
        feed.prepend(page)
        if (feed.childElementCount > 6) feed.lastElementChild.remove()
      } else {
        pages[first + feed.childElementCount] = path
        feed.append(page)
        if (feed.childElementCount > 6) {
          feed.firstElementChild.remove()
          first++
        }
      }
      busy = false
      update()
      window.scrollBy({top:anchor.getBoundingClientRect().top - before, behavior:'instant'})
      scrollY = window.scrollY
      automatic = true
    } catch {
      busy = false
      automatic = false
      if (stopped) return
      update()
      status.textContent = '暂时无法加载，请重试。'
    }
  }
  more.onclick = () => load(false)
  older.onclick = () => load(true)
  window.addEventListener('scroll', () => {
    const down = window.scrollY > scrollY
    scrollY = window.scrollY
    if (automatic && down && !more.hidden && more.getBoundingClientRect().top < innerHeight + 320) load(false)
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
})()
`
export const readerIntegrity = 'sha256-' + createHash('sha256').update(readerScript).digest('base64')
