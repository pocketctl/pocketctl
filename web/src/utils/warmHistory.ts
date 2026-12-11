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
  if (!pages || !page) return
  if (pages.length && (older ? page.proof.last >= pages[0].proof.first : page.proof.first <= pages[pages.length-1].proof.last)) return
  const next = older ? [page, ...pages] : [...pages, page]
  let bytes = 0, count = 0
  for (const part of next) { bytes += part.bytes; count += part.proof.count }
  if (next.length > 32 || bytes > maxWindowBytes || count > 8192) return
  return next
}
