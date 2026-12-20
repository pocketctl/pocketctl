import type { InjectionKey } from 'vue'

export interface SessionFile {
  fileId: string
  generation: number
  revision: number
  turnId: string
  name: string
  size: number
  format: 'markdown' | 'html' | 'png' | 'jpeg' | 'webp'
  pathHashes: string[]
  state: 'uploading' | 'failed' | 'ready' | 'removed'
  reason?: string
  previewUrl?: string
  canRetry?: boolean
}
export const codexFilesKey: InjectionKey<{
  enabled: () => boolean
  resolve: (path: string) => SessionFile | undefined
  open: (fileId: string, opener: HTMLElement) => void
}> = Symbol('codex-files')

export function filePath(href: string) {
  if (!href || href.startsWith('//') || href.length > 4096) return null
  let raw = href
  if (/^file:/i.test(raw)) {
    if (!/^file:\/\/(?:localhost)?\//i.test(raw)) return null
    raw = raw.replace(/^file:\/\/(?:localhost)?/i, '')
  } else if (/^sandbox:\//i.test(raw)) raw = raw.slice(8)
  else if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-z]:[\\/]/i.test(raw)) return null
  try {
    raw = decodeURIComponent(raw.split(/[?#]/)[0]).replace(/\\/g, '/')
  } catch {
    return null
  }
  if (
    /[\x00-\x1f]/.test(raw) ||
    raw.split('/').includes('..') ||
    !/\.(md|markdown|html?|png|jpe?g|webp)$/i.test(raw)
  )
    return null
  return raw.replace(/^(?:\.\/)+/, '').replace(/\/{2,}/g, '/')
}
export async function pathHash(sid: string, p: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sid + '\0' + p))
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('')
}
function external(href: string) {
  if (!/^https?:\/\//i.test(href)) return false
  try {
    const u = new URL(href),
      p = decodeURIComponent(u.pathname)
    return (
      !u.username &&
      !u.password &&
      !/^(localhost|127\.|0\.0\.0\.0$|\[::1\])/i.test(u.hostname) &&
      !/\/(?:blob|tree|raw|src|commit|commits|pull|compare|code|files|documents|file-uploads)(?:\/|$)|\.(?:js|jsx|ts|tsx|go|py|swift|rs|php|kt|cpp|cs|c|h|java|sh|rb|vue|sql|css|json|ya?ml|md|markdown|html?|png|jpe?g|webp)$/i.test(
        p,
      )
    )
  } catch {
    return false
  }
}
export function fileBadge(file: SessionFile, en: boolean) {
  const t = (zh: string, english: string) => (en ? english : zh)
  const ready = file.state === 'ready' && !!file.previewUrl
  const el = document.createElement(ready ? 'a' : 'span')
  el.className = 'codex-file ' + file.state
  el.textContent = file.name
  const status =
    file.state === 'removed'
      ? t('已清理', 'Removed')
      : file.state === 'uploading'
        ? t('上传中', 'Uploading')
        : ready
          ? t('已上传，可预览', 'Uploaded, ready to preview')
          : t('上传失败', 'Upload failed')
  const icon = document.createElement(file.state === 'failed' ? 'button' : 'span')
  icon.className = 'codex-file-state'
  icon.setAttribute('aria-label', status)
  icon.title = status
  icon.textContent =
    file.state === 'removed'
      ? ' ' + status
      : ready
        ? '✓'
        : file.state === 'uploading'
          ? '◌ ' + status
          : 'ⓘ ' + status
  if (ready) {
    el.setAttribute('href', file.previewUrl!)
    el.dataset.file = file.fileId
  } else if (file.state === 'failed') {
    icon.setAttribute('type', 'button')
    icon.dataset.file = file.fileId
    icon.setAttribute('aria-label', file.name + ' · ' + status)
  }
  el.append(icon)
  return el
}
function unavailableFile(path: string, label: string, en: boolean) {
  const name = path.split('/').pop() ?? ''
  if (
    !name ||
    name.startsWith('.') ||
    new TextEncoder().encode(name).length > 255 ||
    /[\u007f\u202a-\u202e\u2066-\u2069]/.test(name)
  )
    return
  const el = document.createElement('span')
  el.className = 'codex-file unavailable'
  el.textContent = label && label !== name && !/[/\\]/.test(label) ? label + ' · ' + name : name
  const state = document.createElement('span')
  state.className = 'codex-file-state'
  state.textContent = en ? ' No preview available' : ' 暂无预览'
  el.append(state)
  return el
}

export function decorateFiles(
  html: string,
  resolve: (path: string) => SessionFile | undefined,
  en: boolean,
  readOnly = false,
) {
  const fragment = document.createElement('template')
  fragment.innerHTML = html
  for (const el of fragment.content.querySelectorAll('a,[data-codex-image]')) {
    const image = el.hasAttribute('data-codex-image')
    const href = el.getAttribute(image ? 'data-codex-image' : 'href') || ''
    if (!image && !readOnly && external(href)) continue
    const path = filePath(href)
    const file = !readOnly && path ? resolve(path) : undefined
    const hint = !readOnly && path && !file ? unavailableFile(path, el.textContent ?? '', en) : undefined
    if (file) el.replaceWith(fileBadge(file, en))
    else if (hint) el.replaceWith(hint)
    else if (image) {
      let name = href.split(/[?#]/)[0]?.split(/[\\/]/).pop() || el.textContent || ''
      try {
        name = decodeURIComponent(name)
      } catch {
        /* display filename only */
      }
      el.replaceWith(document.createTextNode(name.slice(0, 255)))
    } else el.replaceWith(...Array.from(el.childNodes))
  }
  return fragment.innerHTML
}
