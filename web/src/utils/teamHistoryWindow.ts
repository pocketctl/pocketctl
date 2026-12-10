import type { TeamEvent, TeamSession } from '../types/team'

export interface TeamHistoryWindow {
  member: string
  after: number
  through: number
  rows: TeamEvent[]
}

export function participantVersion(room: TeamSession, user?: number): string | undefined {
  const member = room.participants.find(entry => entry.user_id === user && entry.state === 'active')
  if (member?.id && Number.isSafeInteger(member.revision) && room.current_user_role) {
    return JSON.stringify([member.id, member.revision, room.current_user_role])
  }
}

export async function matchesTeamHistory(rows: TeamEvent[], version?: string): Promise<boolean> {
  if (!version || !crypto.subtle) return false
  const tokens = rows.map(row => row.history_token).join('')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tokens))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') === version
}

// Only rows from a successful shared-history HTTP read enter this component's cache.
export class RecentTeamHistory {
  private windows = new Map<string, { value: TeamHistoryWindow; bytes: number }>()
  get(scope: string) { return this.windows.get(scope)?.value }
  delete(scope: string) { this.windows.delete(scope) }
  clear() { this.windows.clear() }
  evictRoom(room: string) {
    for (const scope of this.windows.keys()) if (JSON.parse(scope)[3] === room) this.windows.delete(scope)
  }
  put(scope: string, value: TeamHistoryWindow) {
    this.delete(scope)
    if (!value.rows.length || value.rows.length > 2000) return
    const bytes = new TextEncoder().encode(JSON.stringify(value.rows)).length
    if (bytes > 2 * 1024 * 1024) return
    this.windows.set(scope, { value, bytes })
    let used = Array.from(this.windows.values()).reduce((sum, entry) => sum + entry.bytes, 0)
    for (const [key, entry] of this.windows) {
      if (this.windows.size <= 12 && used <= 8 * 1024 * 1024) break
      used -= entry.bytes
      this.windows.delete(key)
    }
  }
}
