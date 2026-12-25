import { clearScopedDrafts } from './useScopedSessionState'
import { clearReceiptJournals } from '../services/sessionReceiptJournal'
import { personalReadCache } from '../services/personalReadCache'
import { ref, computed } from 'vue'
import { teamDeliveryCache } from '../services/teamDeliveryCache'
import { getRelayOrigin, getRelayWs } from './useEnv'
import { useLocale } from './useLocale'
import { applyQuotaPayload } from './useQuota'
import { clearTeamDrafts } from './useTeamDraft'

export interface UserInfo {
  id: number
  email: string | null
  phone: string | null
  display_name: string | null
  plan?: string | null
  quota?: any
}

const user = ref<UserInfo | null>(null)
const accessToken = ref('')
const refreshToken = ref('')
const offlineIdentity = ref(false)
const OFFLINE_IDENTITY = 'pocketctl_team_offline_identity'
const LOCAL_SIGNOUT = 'pocketctl_signed_out'
const offlineOrigin = () => getRelayOrigin() || location.origin
let authGeneration = 0
let loggingOut = false
let verifiedRelay = ''
function hasOfflineIdentity(): boolean {
  try {
    const saved = JSON.parse(localStorage.getItem(OFFLINE_IDENTITY) || 'null')
    return !!user.value && saved?.user === user.value.id && saved.origin === offlineOrigin()
      && Date.now() >= saved.at && Date.now() - saved.at < 7 * 24 * 60 * 60 * 1000
  } catch { return false }
}
// This is local read permission only; isLoggedIn and accessToken remain unchanged.
const canReadOfflineTeams = computed(() => offlineIdentity.value && hasOfflineIdentity())
const { locale } = useLocale()

// Restore user from localStorage
const savedUser = localStorage.getItem('pocketctl_user')
if (savedUser) {
  try { user.value = JSON.parse(savedUser) } catch {}
}

async function apiRequest(path: string, body: any, auth?: boolean): Promise<{ ok: boolean; data: any }> {
  let result = await fetchOnce(path, body, auth)
  // 携带 access token 的请求遇 401（token 过期/吊销）：刷新后用新 token 重试一次。
  // refresh 请求自身不带 auth，不会进入此分支，因此不会递归。
  if (auth && result.status === 401) {
    const refreshed = await doRefreshToken()
    if (refreshed) result = await fetchOnce(path, body, auth)
  }
  return { ok: result.ok, data: result.data }
}

async function fetchOnce(path: string, body: any, auth?: boolean): Promise<{ ok: boolean; status: number; data: any }> {
  const origin = getRelayOrigin()
  const url = origin ? `${origin}${path}` : path
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (auth && accessToken.value) {
    headers['Authorization'] = `Bearer ${accessToken.value}`
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      credentials: 'include',
    })
    const data = await res.json().catch(() => ({ error: '无效响应' }))
    return { ok: res.ok, status: res.status, data }
  } catch (e) {
    return { ok: false, status: 0, data: { error: '网络请求失败' } }
  }
}

/** GET variant for endpoints like QR status polling (no body, no auth). */
async function apiGet(path: string): Promise<{ ok: boolean; data: any }> {
  const origin = getRelayOrigin()
  const url = origin ? `${origin}${path}` : path
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
    })
    const data = await res.json()
    return { ok: res.ok, data }
  } catch (e) {
    return { ok: false, data: { error: '网络请求失败' } }
  }
}

type AuthenticatedGetResult = { ok: boolean; status: number; data: any }
type AuthenticatedGetOptions = { signal?: AbortSignal }

/** Authenticated GET with one token-refresh retry and optional request cancellation. */
function apiGetAuth(path: string): Promise<Omit<AuthenticatedGetResult, 'status'>>
function apiGetAuth(path: string, options: AuthenticatedGetOptions): Promise<AuthenticatedGetResult>
async function apiGetAuth(path: string, options?: AuthenticatedGetOptions) {
  const signal = options?.signal
  let result = await fetchGetAuth(path, signal)
  signal?.throwIfAborted()
  if (result.status === 401) {
    const refreshed = await doRefreshToken()
    signal?.throwIfAborted()
    if (refreshed) result = await fetchGetAuth(path, signal)
  }
  signal?.throwIfAborted()
  return options ? result : { ok: result.ok, data: result.data }
}

async function fetchGetAuth(path: string, signal?: AbortSignal): Promise<AuthenticatedGetResult> {
  signal?.throwIfAborted()
  const origin = getRelayOrigin()
  const url = origin ? `${origin}${path}` : path
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (accessToken.value) headers['Authorization'] = `Bearer ${accessToken.value}`
  try {
    const res = await fetch(url, { method: 'GET', headers, credentials: 'include', cache: 'no-store', signal })
    const data = await res.json()
    return { ok: res.ok, status: res.status, data }
  } catch {
    signal?.throwIfAborted()
    return { ok: false, status: 0, data: { error: '网络请求失败' } }
  }
}

/**
 * 拉取最新 profile 补全用户信息(主要是 plan 字段)。
 * 老的 localStorage 里可能没有 plan,且 plan 可能在后台被改动,
 * 登录后/恢复登录态后各调一次保持同步。失败静默,不影响登录。
 */
async function fetchProfile() {
  if (!accessToken.value) return
  const generation = authGeneration, origin = offlineOrigin()
  const { ok, data } = await apiGetAuth('/api/user/profile')
  if (!ok || !data?.id || generation !== authGeneration || origin !== offlineOrigin()) return
  user.value = {
    id: data.id,
    email: data.email ?? null,
    phone: data.phone ?? null,
    display_name: data.display_name ?? null,
    plan: data.plan || 'free',
    quota: data.quota,
  }
  applyQuotaPayload(data)
  localStorage.setItem('pocketctl_user', JSON.stringify(user.value))
}

// --- Email Verification Code Auth ---

async function sendEmailCode(email: string): Promise<string | null> {
  const { ok, data } = await apiRequest('/api/auth/email/send', { email, lang: locale.value })
  if (!ok) return data.error || '发送失败'
  return null
}

async function loginViaEmail(email: string, code: string): Promise<string | null> {
  const generation = authGeneration, origin = offlineOrigin()
  const { ok, data } = await apiRequest('/api/auth/email/verify', { email, code, lang: locale.value })
  if (!ok) return data.error || '验证失败'
  if (generation !== authGeneration || origin !== offlineOrigin()) return '登录状态已改变，请重试'
  saveTokens(data)
  return null
}

// --- Device Authorization ---

async function confirmDeviceAuth(userCode: string): Promise<string | null> {
  const { ok, data } = await apiRequest('/api/auth/device/confirm', { user_code: userCode }, true)
  if (!ok) return data.error_description || data.error || '授权失败'
  return null
}

// --- QR Scan-Login (web shows QR → iOS scans/confirms → web polls for token) ---

export interface QrCreateResult {
  qr_token: string
  qr_payload: string
  expires_in: number
  interval: number
}

export type QrStatus = 'pending' | 'scanned' | 'confirmed' | 'expired'

/** Web starts a QR login session. Returns the payload to render into the QR. */
async function createQrLogin(): Promise<{ data: QrCreateResult | null; error: string | null }> {
  const { ok, data } = await apiRequest('/api/auth/qr/create', {})
  if (!ok) return { data: null, error: data.error || '生成二维码失败' }
  return { data, error: null }
}

/**
 * Web polls the QR session status. On 'confirmed' the tokens are already saved
 * here (single call site) and the caller can redirect.
 * Returns: 'pending' | 'scanned' | 'confirmed' (tokens saved) | 'expired' | '<error msg>'
 */
async function pollQrLogin(qrToken: string): Promise<QrStatus | string> {
  const generation = authGeneration, origin = offlineOrigin()
  const { ok, data } = await apiGet(`/api/auth/qr/status?qr_token=${encodeURIComponent(qrToken)}`)
  if (!ok) return data.error || '查询失败'
  if (data.status === 'confirmed') {
    if (generation !== authGeneration || origin !== offlineOrigin()) return '登录状态已改变，请重试'
    saveTokens(data)
    return 'confirmed'
  }
  return data.status as QrStatus
}

// --- Force Kick Daemon ---

async function forceKickDaemon(daemonId: string, emailCode: string): Promise<string | null> {
  // First verify email code
  const verifyResult = await apiRequest('/api/auth/email/verify', { email: user.value?.email, code: emailCode }, true)
  if (!verifyResult.ok) return verifyResult.data.error || '验证码错误'

  // Then force kick
  const kickResult = await apiRequest(`/api/daemons/${daemonId}/forceKick`, {}, true)
  if (!kickResult.ok) return kickResult.data.error || '踢下线失败'
  return null
}

// --- Session Rename ---

async function renameSession(sessionId: string, title: string): Promise<string | null> {
  const origin = getRelayOrigin()
  const url = origin ? `${origin}/api/sessions/${sessionId}/title` : `/api/sessions/${sessionId}/title`
  try {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken.value}` },
      body: JSON.stringify({ title }),
      credentials: 'include',
    })
    const data = await res.json()
    if (!res.ok) return data.error || '重命名失败'
    return null
  } catch {
    return '网络请求失败'
  }
}

// --- Legacy (deprecated) ---

async function login(email: string, password: string): Promise<string | null> {
  const generation = authGeneration, origin = offlineOrigin()
  const { ok, data } = await apiRequest('/api/auth/login', { email, password })
  if (!ok) return data.error || '登录失败'
  if (generation !== authGeneration || origin !== offlineOrigin()) return '登录状态已改变，请重试'
  saveTokens(data)
  return null
}

// --- Token Management ---

/**
 * 判断 access token 是否已过期/无效。解码 JWT payload 段读 exp（秒），
 * 与传入时钟比较；exp 不足 skewSec 缓冲也视为过期，以便提前刷新。
 * 纯函数 + 可注入时钟（参考 rate-limit.ts 风格），便于单测。
 * 任何解码失败 / 无 exp / 空串 → 保守返回 true，触发刷新而非带过期 token 请求。
 */
export function isTokenExpired(token: string, skewSec = 30, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!token) return true
  const parts = token.split('.')
  if (parts.length < 2) return true
  try {
    // payload 段是 base64url：转标准 base64 并补齐 padding 再 atob
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    while (b64.length % 4) b64 += '='
    const payload = JSON.parse(atob(b64))
    if (typeof payload.exp !== 'number') return true
    return payload.exp - skewSec <= nowSec
  } catch {
    return true
  }
}

function saveTokens(data: any) {
  if (loggingOut) return
  localStorage.removeItem(LOCAL_SIGNOUT)
  authGeneration++
  offlineIdentity.value = false
  const cacheOrigin = offlineOrigin(), cacheAuthGeneration = authGeneration, cacheRelay = getRelayWs()
  verifiedRelay = cacheRelay
  personalReadCache.activate({ origin: cacheOrigin + '|' + cacheRelay, user: data.user.id, current: () => getRelayWs() === cacheRelay && user.value?.id === data.user.id }, async () => {
    await Promise.resolve()
    if (loggingOut || offlineOrigin() !== cacheOrigin || getRelayWs() !== cacheRelay || user.value?.id !== data.user.id) return null
    const result = await fetchGetAuth('/api/user/cache-key')
    if (authGeneration !== cacheAuthGeneration || offlineOrigin() !== cacheOrigin || getRelayWs() !== cacheRelay) return null
    if (result.status === 401) { await doRefreshToken(); return null }
    if (result.status === 403) { clearAuthState(); return null }
    return result.ok ? result.data : null
  })
  if (user.value && user.value.id !== data.user?.id) {
    clearTeamDrafts()
    clearScopedDrafts()
    clearReceiptJournals()
    void teamDeliveryCache.purge().catch(() => {})
  }
  accessToken.value = data.access_token
  refreshToken.value = ''
  user.value = data.user
  localStorage.removeItem('pocketctl_access_token')
  localStorage.removeItem('pocketctl_refresh_token')
  localStorage.setItem('pocketctl_user', JSON.stringify(data.user))
  localStorage.setItem(OFFLINE_IDENTITY, JSON.stringify({ user: data.user.id, origin: offlineOrigin(), at: Date.now() }))
}

// Router admission and WebSocket startup can restore the same cookie at once.
// Share that request so Team capability checks do not see two token generations
// during one page load and redirect an authorized user out of their session.
let pendingRefresh: Promise<boolean> | undefined
function doRefreshToken(): Promise<boolean> {
  if (loggingOut || localStorage.getItem(LOCAL_SIGNOUT) === '1') return Promise.resolve(false)
  if (!pendingRefresh) {
    pendingRefresh = refreshAuthToken().finally(() => { pendingRefresh = undefined })
  }
  return pendingRefresh
}

async function refreshAuthToken(): Promise<boolean> {
  const generation = authGeneration, origin = offlineOrigin()
  const legacyRefreshToken = localStorage.getItem('pocketctl_refresh_token') || refreshToken.value
  const body = legacyRefreshToken ? { refresh_token: legacyRefreshToken } : {}
  const { ok, status, data } = await fetchOnce('/api/auth/refresh', body)
  if (generation !== authGeneration || origin !== offlineOrigin()) return false
  localStorage.removeItem('pocketctl_access_token')
  localStorage.removeItem('pocketctl_refresh_token')
  if (!ok || !data?.access_token || !data?.user?.id) {
    if (status === 0 || status === 408 || status === 429 || status >= 500) {
      // Network/service failure is not a server revocation. Never persist a token.
      offlineIdentity.value = hasOfflineIdentity()
      accessToken.value = ''
      return false
    }
    clearAuthState()
    return false
  }
  saveTokens(data)
  return true
}

function clearAuthState() {
  personalReadCache.invalidate()
  clearTeamDrafts()
  clearScopedDrafts()
  clearReceiptJournals()
  authGeneration++
  offlineIdentity.value = false
  localStorage.removeItem(OFFLINE_IDENTITY)
  void teamDeliveryCache.purge().catch(()=>{})
  user.value = null
  accessToken.value = ''
  refreshToken.value = ''
  localStorage.removeItem('pocketctl_access_token')
  localStorage.removeItem('pocketctl_refresh_token')
  localStorage.removeItem('pocketctl_user')
}

async function logout() {
  loggingOut = true
  const legacyRefreshToken = localStorage.getItem('pocketctl_refresh_token') || refreshToken.value
  // Fence cookie restoration even if logout is offline or its response is lost.
  // Only an explicit successful login clears this local sign-out intent.
  localStorage.setItem(LOCAL_SIGNOUT, '1')
  clearAuthState() // Also closes the socket synchronously via the identity watcher.
  try {
    await apiRequest('/api/auth/logout', legacyRefreshToken ? { refresh_token: legacyRefreshToken } : {})
  } catch {} finally { loggingOut = false }
}

// Other tabs immediately drop auth, plaintext and keys; do not rebroadcast.
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  let invalidate = event.key === 'pocketctl-personal-cache-invalidation' || event.key === 'pocketctl_relay_url'
  if (event.key === 'pocketctl_user') {
    try { invalidate = JSON.parse(event.newValue || 'null')?.id !== user.value?.id } catch { invalidate = true }
  }
  if (!invalidate) return
  // Another tab owns the new identity. Never remove its profile or rebroadcast a logout.
  personalReadCache.invalidate(false)
  clearTeamDrafts()
  clearScopedDrafts()
  clearReceiptJournals()
  authGeneration++
  accessToken.value = ''; user.value = null; offlineIdentity.value = false
})

if (typeof window !== 'undefined') window.addEventListener('focus', () => {
  if (verifiedRelay && getRelayWs() !== verifiedRelay) clearAuthState()
})

const isLoggedIn = computed(() => !!accessToken.value && !!user.value)

export function useAuth() {
  return {
    user, accessToken, refreshToken, isLoggedIn, canReadOfflineTeams,
    login,                            // legacy (deprecated)
    sendEmailCode, loginViaEmail,     // email verification code
    confirmDeviceAuth,                // device authorization
    createQrLogin, pollQrLogin,       // QR scan-login (web side)
    forceKickDaemon,                  // force kick daemon
    renameSession,                    // session rename
    fetchProfile,                     // refresh user profile (e.g. after plan change)
    apiRequest,
    apiGetAuth,                       // authenticated GET with one token-refresh retry
    doRefreshToken, logout,
  }
}
