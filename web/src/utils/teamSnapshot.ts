import { toRaw } from 'vue'

// A revision alone misses changes to native IDs, permissions and availability.
// Compare only bounded JSON responses, never the accumulated event history.
export function sameTeamSnapshot<T>(current: T, next: T): boolean {
  if (current === next) return true
  if (Array.isArray(current) && Array.isArray(next)) {
    if (current.length !== next.length) return false
    if (!next.length) return true
  }
  return JSON.stringify(toRaw(current)) === JSON.stringify(toRaw(next))
}
