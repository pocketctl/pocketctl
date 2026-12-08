import type { TeamCodeScope, TeamCodeStep } from './team'

export function containsPath(root: string, path: string) {
  return path === root || path.startsWith(root + '/')
}

export function matchingCodeGrant(code: TeamCodeStep, grants: TeamCodeScope[]) {
  return grants.find(g => g.repository === code.repository && g.base_sha === code.base_sha && g.grant_revision === code.grant_revision)
}

export function validStepGrant(code: TeamCodeStep, grants: TeamCodeScope[]) {
  const grant = matchingCodeGrant(code, grants)
  return !!grant && ((code.kind !== 'staging' && code.kind !== 'production') || !!grant.deploy_environments?.includes(code.kind)) && code.paths.length > 0 && code.paths.every(p => grant.paths.some(root => containsPath(root,p))) &&
    code.tools.every(t => grant.tools.includes(t))
}

export function reselectCodeGrant(code: TeamCodeStep, grant: TeamCodeScope): TeamCodeStep {
  // Retain only paths covered by both choices, including a newly narrowed grant.
  const paths = code.repository === grant.repository ? [
    ...code.paths.filter(p => grant.paths.some(root => containsPath(root,p))),
    ...grant.paths.filter(p => code.paths.some(root => containsPath(root,p))),
  ] : []
  return {kind:code.kind, repository:grant.repository, base_sha:grant.base_sha, grant_revision:grant.grant_revision,
    paths:[...new Set(paths)], tools:code.tools.filter(t => grant.tools.includes(t))}
}
