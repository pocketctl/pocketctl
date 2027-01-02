import type { Grant } from './source'

function strings(list: unknown) {
  return Array.isArray(list) && list.every((value) => typeof value === 'string' && value.length > 0)
}

export function validScope(g: Grant | null): g is Grant {
  return (
    !!g &&
    Number.isSafeInteger(g.userId) &&
    g.userId > 0 &&
    typeof g.revision === 'string' &&
    !!g.revision &&
    typeof g.personal === 'boolean' &&
    strings(g.hosts) &&
    strings(g.allow) &&
    Array.isArray(g.teams) &&
    g.teams.every((t) => typeof t?.id === 'string' && !!t.id && typeof t.stats === 'boolean')
  )
}

// SQL result order and JSON property order are not authorization changes.
// Keep the server response intact, including the association of each team with its stats flag.
export function scopeKey(g: Grant) {
  return JSON.stringify([
    g.userId,
    g.revision,
    g.personal,
    g.personalBoard === true,
    g.personalBoardKey,
    g.personalBoardExpiresAt,
    [...new Set(g.hosts)].sort(),
    [...new Set(g.allow)].sort(),
    [...new Set(g.teams.map((t) => JSON.stringify([t.id, t.stats])))].sort(),
  ])
}

export function scopedPersonal(g: Grant) {
  return (
    !g.personal &&
    g.personalBoard === true &&
    g.hosts.length > 0 &&
    typeof g.personalBoardKey === 'string' &&
    !!g.personalBoardKey &&
    Number.isSafeInteger(g.personalBoardExpiresAt) &&
    g.personalBoardExpiresAt! > Date.now()
  )
}
