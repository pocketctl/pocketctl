import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'
import DashboardView from './views/DashboardView.vue'
import DeviceAuthView from './views/DeviceAuthView.vue'
import HostsView from './views/HostsView.vue'
import LoginView from './views/LoginView.vue'
import SessionDetail from './views/SessionDetail.vue'
import SessionDocumentPage from './views/SessionDocumentPage.vue'
import SessionWorkspace from './views/SessionWorkspace.vue'
import SettingsView from './views/SettingsView.vue'
import TokenUsage from './views/TokenUsage.vue'
import AttentionInboxView from './views/AttentionInboxView.vue'
import MemoryView from './views/MemoryView.vue'
import TeamsView from './views/TeamsView.vue'
import TeamSessionDetail from './views/TeamSessionDetail.vue'
import TeamSessionListView from './views/TeamSessionListView.vue'
import { useAuth } from './composables/useAuth'
import { useTeamAccess } from './composables/useTeamAccess'
import { isPwaMobileShellEnabled } from './composables/useEnv'
import { isMobileViewport } from './composables/useResponsiveLayout'

export const appRoutes: RouteRecordRaw[] = [
  { path: '/login', component: LoginView },
  { path: '/login/cli', component: DeviceAuthView },
  { path: '/', component: DashboardView, meta: { requiresAuth: true } },
  { path: '/sessions', component: SessionWorkspace, meta: { requiresAuth: true } },
  { path: '/session/:id/documents/open', name: 'session-document-link', component: SessionDocumentPage, meta: { requiresAuth: true, standalone: true } },
  { path: '/session/:id/documents/:documentId/:versionId', name: 'session-document', component: SessionDocumentPage, meta: { requiresAuth: true, standalone: true } },
  { path: '/session/:id', component: SessionDetail, props: true, meta: { requiresAuth: true } },
  { path: '/tokens', component: TokenUsage, meta: { requiresAuth: true } },
  { path: '/settings', component: SettingsView, meta: { requiresAuth: true } },
  { path: '/hosts', component: HostsView, meta: { requiresAuth: true } },
  { path: '/inbox', component: AttentionInboxView, meta: { requiresAuth: true } },
  { path: '/im/return/:token', component: () => import('./views/PilotReturn.vue'), meta: { requiresAuth: true } },
  { path: '/board', component: () => import('./views/PilotView.vue'), meta: { requiresAuth: true } },
  { path: '/workspace', component: () => import('./views/PilotView.vue'), meta: { requiresAuth: true } },
  { path: '/memory', component: MemoryView, meta: { requiresAuth: true } },
  { path: '/admin/statistics', component: () => import('./views/PlatformStatisticsView.vue'), meta: { requiresAuth: true } },
  { path: '/teams', component: TeamsView, meta: { requiresAuth: true, requiresTeam: true } },
  { path: '/team/:teamId/sessions', name: 'team-sessions', component: TeamSessionListView, props: true, meta: { requiresAuth: true, requiresTeam: true, sessionScope: 'team' } },
  { path: '/team/:teamId/session/:id', name: 'team-session', component: TeamSessionDetail, props: true, meta: { requiresAuth: true, requiresTeam: true, sessionScope: 'team' } },
]

export function resolveAuthenticatedLanding(
  path: string,
  mobileShellEnabled = isPwaMobileShellEnabled(),
  mobile = isMobileViewport(),
): string | null {
  return path === '/' && mobileShellEnabled && mobile ? '/sessions' : null
}

export function createPocketctlRouter() {
  const router = createRouter({
    history: createWebHistory('/app/'),
    routes: appRoutes,
  })

  router.beforeEach(async (to, from) => {
    if (to.name === 'team-session' && from.matched.some(record => record.path === '/session/:id')) {
      to.meta.fromPersonalSession = true
    }
    const { accessToken, doRefreshToken, canReadOfflineTeams } = useAuth()
    if (!accessToken.value) await doRefreshToken()
    if (to.meta.requiresAuth && !accessToken.value) {
      if (canReadOfflineTeams?.value) return to.path === '/teams' ? true : '/teams'
      return '/login'
    }
    if (to.meta.requiresTeam) {
      const access = useTeamAccess()
      await access.refresh()
      // An unavailable network must not hide this account's local outbox.
      // The detail view stays read-only until its own authorized load succeeds.
      if (access.denied.value) return '/sessions'
    }
    if (to.path === '/login' && accessToken.value) {
      return resolveAuthenticatedLanding('/') || '/'
    }
    if (accessToken.value) {
      const landing = resolveAuthenticatedLanding(to.path)
      if (landing) return landing
    }
    return true
  })

  return router
}
