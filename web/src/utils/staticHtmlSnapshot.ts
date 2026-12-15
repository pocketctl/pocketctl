import { defaultTreeAdapter, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5'

export const STATIC_DOCUMENT_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  "connect-src 'none'",
  "font-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

export function removeStaticDocumentChildFrames(source: string): string {
  const fragment = parseFragment(source)
  const pending: DefaultTreeAdapterTypes.ParentNode[] = [fragment]
  while (pending.length) {
    const parent = pending.pop()!
    for (const child of [...parent.childNodes]) {
      if (!defaultTreeAdapter.isElementNode(child)) continue
      if (['iframe', 'frame', 'frameset', 'noscript'].includes(child.tagName.toLowerCase())) {
        defaultTreeAdapter.detachNode(child)
      } else {
        pending.push(child)
        if (child.tagName === 'template' && 'content' in child) {
          pending.push((child as DefaultTreeAdapterTypes.Template).content)
        }
      }
    }
  }
  return serialize(fragment)
}

export function buildStaticDocumentSrcdoc(source: string): string {
  const staticSource = removeStaticDocumentChildFrames(source)
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${STATIC_DOCUMENT_CSP}"><meta name="referrer" content="no-referrer"></head><body>${staticSource}</body></html>`
}
