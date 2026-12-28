export interface HistoryWindowProof { first: number; last: number; count: number; version: string }
export interface HistoryPage { proof: HistoryWindowProof; events: any[]; bytes: number }
export interface WarmHistory { pages: HistoryPage[]; hasMore: boolean }

const maxWindowBytes = 2 * 1024 * 1024
const encoder = new TextEncoder()
export class HistoryPageCapture {
  private events: any[] = []
  private bytes = 0
  append(events: any[]) {
    if (this.bytes > maxWindowBytes) return
    this.bytes += encoder.encode(JSON.stringify(events)).length
    if (this.bytes <= maxWindowBytes) this.events.push(...events)
    else this.events = []
  }
  finish(proof?: HistoryWindowProof): HistoryPage | undefined {
    if (!proof || !Number.isSafeInteger(proof.first) || proof.first <= 0 || !Number.isSafeInteger(proof.last) ||
        proof.last < proof.first || !Number.isSafeInteger(proof.count) || proof.count < 1 ||
        !/^[a-f0-9]{64}$/.test(proof.version) || !this.events.length || this.bytes > maxWindowBytes) return
    return {proof, events: this.events, bytes: this.bytes}
  }
}

export function extendWarmPages(pages: HistoryPage[] | undefined, page: HistoryPage | undefined, older: boolean): HistoryPage[] | undefined {
  if (!pages) return
  // A bad older page cannot invalidate a verified tail. The caller stops
  // extending that end once the loaded cursor has moved past the saved edge.
  if (!page) return older && pages.length ? pages : undefined
  if (pages.length && (older ? page.proof.last >= pages[0].proof.first : page.proof.first <= pages[pages.length-1].proof.last)) return
  const next = older ? [page, ...pages] : [...pages, page]
  let bytes = 0, count = 0, start = next.length
  while (start && next.length - start < 32) {
    const part = next[start - 1]
    bytes += part.bytes
    count += part.proof.count
    if (bytes > maxWindowBytes || count > 8192) break
    start--
  }
  if (!start) return next
  if (start === next.length) return
  // Never turn a complete cross-page stream into an orphaned tail, including
  // streams interleaved with other turns. Keep the ordinary replay fallback.
  const seen = new Set<string>()
  for (const part of next.slice(start)) {
    for (const event of part.events) {
      const id = event.stream_id ?? event.payload?.stream_id
      if (!id || seen.has(id)) continue
      if (Number(event.chunk_seq ?? event.payload?.chunk_seq) !== 0) return
      seen.add(id)
    }
  }
  return next.slice(start)
}
