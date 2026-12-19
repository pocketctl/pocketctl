import { createHash } from 'node:crypto'
import { defaultTreeAdapter as tree, parseFragment, serialize, type DefaultTreeAdapterTypes as T } from 'parse5'

export class FileError extends Error {
  constructor(
    readonly code = 'not_found',
    readonly status = 404,
  ) {
    super(code)
  }
}
export const MiB = 1024 * 1024
export const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex')
export const validKey = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
export const types = {
  markdown: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
}
const extensions: Record<string, string> = {
  md: 'markdown',
  markdown: 'markdown',
  htm: 'html',
  html: 'html',
  jpeg: 'jpeg',
  jpg: 'jpeg',
  png: 'png',
  webp: 'webp',
}
export interface Metadata {
  name: string
  generatedAt: string
  fileId: string
  turnId: string
  pathHashes: string[]
  generation: number
  format: string
  size: number
  sha256: string
  failure?: string
}
function reject(): never {
  throw new FileError('unsafe', 422)
}
export function validateFile(input: unknown): Metadata {
  const f = input as Metadata
  if (
    !f ||
    typeof f.generatedAt !== 'string' ||
    f.generatedAt.length > 40 ||
    !Number.isFinite(Date.parse(f.generatedAt)) ||
    !validKey(f.fileId) ||
    !Number.isSafeInteger(f.generation) ||
    f.generation < 1 ||
    typeof f.turnId !== 'string' ||
    !f.turnId ||
    f.turnId.length > 256 ||
    /[\0-\x1f]/.test(f.turnId) ||
    typeof f.name !== 'string' ||
    Buffer.byteLength(f.name) > 255 ||
    !f.name.includes('.') ||
    f.name !== f.name.trim() ||
    /^[.]/.test(f.name) ||
    /[\\/:?#\0-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(f.name) ||
    !Object.hasOwn(types, f.format) ||
    (extensions[f.name.split('.').at(-1)!.toLowerCase()] !== f.format &&
      !(/\.webp$/i.test(f.name) && ['png', 'jpeg'].includes(f.format))) ||
    !Array.isArray(f.pathHashes) ||
    !f.pathHashes.length ||
    f.pathHashes.length > 4 ||
    !f.pathHashes.every(validKey)
  )
    reject()
  if (f.failure !== undefined) {
    if (!['unsafe', 'changed', 'unsupported', 'too_large'].includes(f.failure) || f.size !== 0 || f.sha256 !== '')
      reject()
  } else if (
    !Number.isSafeInteger(f.size) ||
    f.size < 1 ||
    f.size > (['markdown', 'html'].includes(f.format) ? 2 : 3) * MiB ||
    !validKey(f.sha256)
  )
    reject()
  return f
}

// Rebuild a small, passive HTML vocabulary. No foreign namespaces, style
// sheets, href/src, custom elements, embedded resources or interactive controls.
const tags = new Set(
  'article section header footer main aside nav h1 h2 h3 h4 h5 h6 p br hr pre code kbd samp ol ul li dl dt dd blockquote em strong b i u del ins small sup sub span div figure figcaption table thead tbody tfoot tr th td caption mark time s a'.split(
    ' ',
  ),
)
const discard = new Set(
  'script style iframe template object embed svg math canvas noscript video audio form textarea button select picture'.split(
    ' ',
  ),
)
export function staticHTML(source: string) {
  const fragment = parseFragment(source)
  let count = 0
  const visit = (parent: T.ParentNode, depth: number) => {
    if (depth > 60) reject()
    const children: T.ChildNode[] = []
    for (const node of parent.childNodes) {
      if (++count > 40000) reject()
      if (tree.isTextNode(node)) {
        children.push(node)
        continue
      }
      if (
        !tree.isElementNode(node) ||
        node.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
        discard.has(node.tagName)
      )
        continue
      visit(node, depth + 1)
      if (!tags.has(node.tagName)) {
        children.push(...node.childNodes)
        continue
      }
      if (node.tagName === 'a') node.tagName = node.nodeName = 'span'
      node.attrs = node.attrs.filter((a) => ['colspan', 'rowspan'].includes(a.name) && /^[1-9]\d?$/.test(a.value))
      children.push(node)
    }
    parent.childNodes = children
  }
  visit(fragment, 0)
  const body = serialize(fragment)
  if (!body.trim() || Buffer.byteLength(body) > 2 * MiB) reject()
  return body
}
const secret =
  /(?:-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|LTAI[a-zA-Z0-9]{12,}|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}|Bearer[ \t]+[\w.~+/-]{8,}|(?:access[_-]?key|api[_-]?key|token|password|secret|signature|authorization)["']?\s*[:=]\s*["']?[^"'\s,;&}\]]{5,}|(?:mysql|postgres(?:ql)?|redis):\/\/[^:\s]{1,128}:[^@\s]{1,256}@)/i
export async function inspectContent(
  f: Pick<Metadata, 'size' | 'sha256' | 'format'>,
  body: Buffer,
): Promise<Buffer> {
  if (f.size !== body.length || digest(body) !== f.sha256) throw new FileError('integrity', 422)
  if (f.format === 'markdown' || f.format === 'html') {
    let source: string
    try {
      source = new TextDecoder('utf-8', { fatal: true }).decode(body)
    } catch {
      reject()
    }
    if (/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(source) || secret.test(source)) reject()
    if (f.format === 'markdown') return body
    const safe = staticHTML(source)
    if (secret.test(safe.replace(/<[^>]*>/g, ''))) reject()
    return Buffer.from(safe)
  }
  // Untrusted hosts cannot use a forged extension to select a vector decoder.
  if (
    !(
      (f.format === 'png' && body.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') ||
      (f.format === 'jpeg' && body[0] === 255 && body[1] === 216 && body[2] === 255) ||
      (f.format === 'webp' && body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP')
    )
  )
    reject()
  try {
    const { default: sharp } = await import('sharp')
    const image = sharp(body, { limitInputPixels: 16_000_000, failOn: 'warning', sequentialRead: true })
    const meta = await image.metadata()
    if (
      meta.format !== f.format ||
      (meta.pages ?? 1) !== 1 ||
      meta.exif ||
      meta.xmp ||
      meta.iptc ||
      meta.icc ||
      !meta.height ||
      !meta.width ||
      Math.max(meta.height, meta.width) > 16384
    )
      reject()
    // Force full decoding without another lossy encode on already compressed pixels.
    if (
      meta.comments?.length ||
      (f.format === 'jpeg' && body.readUInt16BE(body.length - 2) !== 0xffd9) ||
      (f.format === 'png' && body.subarray(-12).toString('hex') !== '0000000049454e44ae426082') ||
      (f.format === 'webp' && body.readUInt32LE(4) !== body.length - 8)
    )
      reject()
    await image.timeout({ seconds: 8 }).resize(32, 32, { fit: 'inside' }).raw().toBuffer()
    return body
  } catch (error) {
    if (error instanceof FileError) throw error
    reject()
  }
}
