import {failureRetentionSettings,type FailureRetentionSettings} from './maintenance/dead-letters.js'
import {isAbsolute} from 'node:path'
import {dailyMaintenanceSchedule} from './maintenance/daily.js'
/**
 * Strict environment parsing for the pocketctl-memory service. Every value is
 * validated at startup: production must fail fast on missing infrastructure
 * configuration, and error messages must never echo secret values.
 */

import { loadSkillConfig, type SkillConfig } from './skills/config.js'
import { loadGitSyncConfig, type GitSyncConfig } from './git-sync/config.js'
import type { SourceRetentionSettings } from './retention/source.js'
import type { InboxRetentionSettings } from './inbox/retention.js'

export type MemoryMode = 'off' | 'shadow' | 'enabled'
export type MemoryLogLevel = 'debug' | 'info' | 'warn' | 'error'
export type MemoryMetricsBind = 'loopback' | 'all'
export type MemoryApiBind = 'loopback' | 'all'

export const MEMORY_PROVIDER_ID = 'pocketctl-memory' as const

/** Model adapter settings; presence means the adapter is configured/ready. */
export interface ModelAdapterSettings {
  provider: 'openai-compatible'
  baseUrl: string
  model: string
  apiKey: string
  pricingConfigured: boolean
  inputCostMicrosPerMillionTokens: number
  outputCostMicrosPerMillionTokens: number
}

export interface TextAdapterSettings extends ModelAdapterSettings {
  thinking?: 'enabled' | 'disabled'
}

export interface MimoTextSettings {
  provider: 'mimo-realtime'
  baseUrl: string
  model: string
  apiKey: string
  thinking: 'disabled'
}

export interface EmbeddingAdapterSettings extends ModelAdapterSettings {
  dimensions: number
}

export interface TombstoneHmacKey {
  version: string
  key: string
}

export interface ProviderBudgetSettings {
  key: string
  textMaxRequests: number
  textWindow: 'lifetime' | 'daily-asia-shanghai'
  textMaxInputTokens: number
  textMaxOutputTokens: number
  textMaxOutputTokensPerRequest: number
  embeddingMaxRequests: number
  embeddingMaxTokens: number
}

export interface WikiProviderBudgetSettings {
  key: string
  textRequestLimit: number
  textInputTokenLimit: number
  textOutputTokenLimit: number
  textMaxOutputTokensPerRequest: number
}

export interface MemoryConfig {
  lifecycleMode?: 'off'|'shadow'|'enabled'
  /** Optional only for historical explicit fixtures. Always populated by the loader. */
  maintenanceSchedule?: typeof dailyMaintenanceSchedule
  failureRetention?: FailureRetentionSettings
  dataRetention?: SourceRetentionSettings
  inboxRetention?: InboxRetentionSettings
  delegatedPublishMode?: 'off'|'enabled'
  personalAutoAcceptMode?: 'off'|'assist'
  reviewAutomationMode?: 'off'|'shadow'|'assist'
  /** Always set by loadMemoryConfig; optional for historical explicit fixtures. */
  gitSync?: GitSyncConfig
  skill: SkillConfig
  mode: MemoryMode
  sharedScopesMode: SharedScopesMode
  codegraphMode: SharedScopesMode
  wikiMode: SharedScopesMode
  codegraphMaxConcurrency: number
  wikiMaxConcurrency: number
  wikiMaxPages: number
  wikiMaxSections: number
  wikiMaxSourceChars: number
  codeSnapshotRetentionDays: number
  port: number
  apiBind: MemoryApiBind
  metricsPort: number
  metricsBind: MemoryMetricsBind
  schemaStartup?:'auto'|'verify'|'legacy-migrate'
  sourceArchive?:{directory:string;namespace:string}
  databaseNamespace?: 'public'|'memory'
  /** Finite direct-launch policy; other canonical source families stay dormant. */
  sharedSourceProfile?: 'personal-relay-only'
  databaseUrl: string
  dbPoolMax: number
  relayUrl: string
  relayIssuer: string
  providerId: typeof MEMORY_PROVIDER_ID
  providerVersion: string
  providerClientId: string
  providerClientSecret: string
  workerId: string
  pollIntervalMs: number
  httpTimeoutMs: number
  jobLeaseMs: number
  compileBatchIntervalMs: number
  episodeStabilizationMs: number
  extractionDebounceMs: number
  extractionMaxRunsPerEpisode: number
  extractionNotBefore: Date | null
  hmacKey: string
  logLevel: MemoryLogLevel
  isProduction: boolean
  textModel: TextAdapterSettings | undefined
  mimoTextModel: MimoTextSettings | undefined
  embeddingModel: EmbeddingAdapterSettings | undefined
  providerBudget: ProviderBudgetSettings | undefined
  wikiProviderBudget: WikiProviderBudgetSettings | undefined
  modelTimeoutMs: number
  recallEmbeddingTimeoutMs: number
  extractionMaxChars: number
  allowedOrigins: readonly string[]
  allowedHosts: readonly string[]
  compactSnapshotInstallations: readonly string[]
  projectionScanJobIds: readonly string[]
  projectionScanInstallations: readonly string[]
  pageDerivedWriteInstallations: readonly string[]
  installationAllowlist: readonly string[]
  tombstoneHmacKeys: readonly TombstoneHmacKey[]
}

function parseWikiProviderBudget(
  env: Record<string, string | undefined>,
): WikiProviderBudgetSettings | undefined {
  const names = [
    'MEMORY_WIKI_PROVIDER_BUDGET_KEY',
    'MEMORY_WIKI_TEXT_REQUEST_LIMIT',
    'MEMORY_WIKI_TEXT_INPUT_TOKEN_LIMIT',
    'MEMORY_WIKI_TEXT_OUTPUT_TOKEN_LIMIT',
    'MEMORY_WIKI_TEXT_MAX_OUTPUT_TOKENS_PER_REQUEST',
  ] as const
  const configured = names.filter(name => env[name] !== undefined && env[name] !== '')
  if (configured.length === 0) return undefined
  for (const name of names) {
    if (env[name] === undefined || env[name] === '') {
      throw new ConfigError(`${name} is required when Wiki provider budget is configured`)
    }
  }
  const key = env.MEMORY_WIKI_PROVIDER_BUDGET_KEY!
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(key)) {
    throw new ConfigError('MEMORY_WIKI_PROVIDER_BUDGET_KEY must be a bounded identifier')
  }
  const textOutputTokenLimit = parseBoundedInteger(
    'MEMORY_WIKI_TEXT_OUTPUT_TOKEN_LIMIT', env.MEMORY_WIKI_TEXT_OUTPUT_TOKEN_LIMIT, 0, 1, 1_000_000_000,
  )
  const textMaxOutputTokensPerRequest = parseBoundedInteger(
    'MEMORY_WIKI_TEXT_MAX_OUTPUT_TOKENS_PER_REQUEST',
    env.MEMORY_WIKI_TEXT_MAX_OUTPUT_TOKENS_PER_REQUEST,
    0, 1, 1_000_000,
  )
  if (textMaxOutputTokensPerRequest > textOutputTokenLimit) {
    throw new ConfigError('MEMORY_WIKI_TEXT_MAX_OUTPUT_TOKENS_PER_REQUEST must not exceed MEMORY_WIKI_TEXT_OUTPUT_TOKEN_LIMIT')
  }
  return {
    key,
    textRequestLimit: parseBoundedInteger(
      'MEMORY_WIKI_TEXT_REQUEST_LIMIT', env.MEMORY_WIKI_TEXT_REQUEST_LIMIT, 0, 1, 1_000_000,
    ),
    textInputTokenLimit: parseBoundedInteger(
      'MEMORY_WIKI_TEXT_INPUT_TOKEN_LIMIT', env.MEMORY_WIKI_TEXT_INPUT_TOKEN_LIMIT, 0, 1, 1_000_000_000,
    ),
    textOutputTokenLimit,
    textMaxOutputTokensPerRequest,
  }
}

function parseUtcTimestamp(envName: string, raw: string | undefined): Date | null {
  if (raw === undefined || raw === '') return null
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(raw)) {
    throw new ConfigError(`${envName} must be an ISO-8601 UTC timestamp`)
  }
  const value = new Date(raw)
  if (Number.isNaN(value.getTime())) throw new ConfigError(`${envName} must be an ISO-8601 UTC timestamp`)
  return value
}

function parseProviderBudget(env: Record<string, string | undefined>): ProviderBudgetSettings | undefined {
  const names = [
    'MEMORY_PROVIDER_BUDGET_KEY',
    'MEMORY_TEXT_BUDGET_MAX_REQUESTS',
    'MEMORY_TEXT_BUDGET_MAX_INPUT_TOKENS',
    'MEMORY_TEXT_BUDGET_MAX_OUTPUT_TOKENS',
    'MEMORY_TEXT_MAX_OUTPUT_TOKENS_PER_REQUEST',
    'MEMORY_EMBEDDING_BUDGET_MAX_REQUESTS',
    'MEMORY_EMBEDDING_BUDGET_MAX_TOKENS',
  ] as const
  const configured = names.filter(name => env[name] !== undefined && env[name] !== '')
  if (configured.length === 0) return undefined
  for (const name of names) {
    if (env[name] === undefined || env[name] === '') throw new ConfigError(`${name} is required when provider budget is configured`)
  }
  const key = env.MEMORY_PROVIDER_BUDGET_KEY!
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(key)) {
    throw new ConfigError('MEMORY_PROVIDER_BUDGET_KEY must be a bounded identifier')
  }
  const textWindow = env.MEMORY_TEXT_BUDGET_WINDOW || 'lifetime'
  if (textWindow !== 'lifetime' && textWindow !== 'daily-asia-shanghai') {
    throw new ConfigError('MEMORY_TEXT_BUDGET_WINDOW must be lifetime or daily-asia-shanghai')
  }
  return {
    key,
    textMaxRequests: parseBoundedInteger('MEMORY_TEXT_BUDGET_MAX_REQUESTS', env.MEMORY_TEXT_BUDGET_MAX_REQUESTS, 0, 0, 1_000_000),
    textWindow,
    textMaxInputTokens: parseBoundedInteger('MEMORY_TEXT_BUDGET_MAX_INPUT_TOKENS', env.MEMORY_TEXT_BUDGET_MAX_INPUT_TOKENS, 0, 0, 1_000_000_000),
    textMaxOutputTokens: parseBoundedInteger('MEMORY_TEXT_BUDGET_MAX_OUTPUT_TOKENS', env.MEMORY_TEXT_BUDGET_MAX_OUTPUT_TOKENS, 0, 0, 1_000_000_000),
    textMaxOutputTokensPerRequest: parseBoundedInteger('MEMORY_TEXT_MAX_OUTPUT_TOKENS_PER_REQUEST', env.MEMORY_TEXT_MAX_OUTPUT_TOKENS_PER_REQUEST, 0, 1, 1_000_000),
    embeddingMaxRequests: parseBoundedInteger('MEMORY_EMBEDDING_BUDGET_MAX_REQUESTS', env.MEMORY_EMBEDDING_BUDGET_MAX_REQUESTS, 0, 0, 1_000_000),
    embeddingMaxTokens: parseBoundedInteger('MEMORY_EMBEDDING_BUDGET_MAX_TOKENS', env.MEMORY_EMBEDDING_BUDGET_MAX_TOKENS, 0, 0, 1_000_000_000),
  }
}

const MODES: readonly MemoryMode[] = ['off', 'shadow', 'enabled']
const LOG_LEVELS: readonly MemoryLogLevel[] = ['debug', 'info', 'warn', 'error']
const METRICS_BINDS: readonly MemoryMetricsBind[] = ['loopback', 'all']
const MIN_HMAC_KEY_BYTES = 32
const MAX_WORKER_ID_LENGTH = 64

class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

function parseEnum<T extends string>(envName: string, raw: string | undefined, allowed: readonly T[], fallback: T): T {
  // Only an absent variable falls back; an explicitly empty value is a
  // configuration error rather than a silent default.
  const value = raw === undefined ? fallback : raw
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ConfigError(`${envName} must be one of ${allowed.join('|')}`)
  }
  return value as T
}

function parseBoundedInteger(
  envName: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === '') return fallback
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new ConfigError(`${envName} must be an integer`)
  }
  const value = Number(raw)
  if (value < min || value > max) {
    throw new ConfigError(`${envName} must be between ${min} and ${max}`)
  }
  return value
}

/**
 * Normalize a relay origin: only http/https, no credentials, no path/query.
 * Deriving anything from a request Host is forbidden; url and issuer are
 * validated independently.
 */
function parseHttpOrigin(envName: string, raw: string | undefined): string {
  if (raw === undefined || raw === '') return ''
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError(`${envName} must be a valid http(s) origin`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${envName} must use http or https`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConfigError(`${envName} must not embed credentials`)
  }
  return `${url.protocol}//${url.host}`
}

/**
 * Parse a model API base URL: http(s), no credentials, no query/fragment.
 * Unlike relay origins a bounded path is allowed (`.../v1`).
 */
function parseModelBaseUrl(envName: string, raw: string | undefined): string {
  let url: URL
  try {
    url = new URL(raw ?? '')
  } catch {
    throw new ConfigError(`${envName} must be a valid http(s) URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${envName} must use http or https`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConfigError(`${envName} must not embed credentials`)
  }
  if (url.search !== '' || url.hash !== '') {
    throw new ConfigError(`${envName} must not carry a query or fragment`)
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`
}

/**
 * Model adapter groups are all-or-nothing: a configured provider requires
 * every member variable, and production may omit the group entirely (feature
 * modes default to off). Error messages name variables, never values.
 */
function parseModelAdapter(env: Record<string, string | undefined>, prefix: 'MEMORY_TEXT' | 'MEMORY_EMBEDDING'): ModelAdapterSettings | undefined {
  const provider = env[`${prefix}_PROVIDER`]
  if (provider === undefined || provider === '') return undefined
  if (provider !== 'openai-compatible') {
    throw new ConfigError(`${prefix}_PROVIDER must be openai-compatible`)
  }
  const baseUrl = env[`${prefix}_BASE_URL`]
  if (baseUrl === undefined || baseUrl === '') throw new ConfigError(`${prefix}_BASE_URL is required when ${prefix}_PROVIDER is configured`)
  const model = env[`${prefix}_MODEL`]
  if (model === undefined || model === '') throw new ConfigError(`${prefix}_MODEL is required when ${prefix}_PROVIDER is configured`)
  const apiKey = env[`${prefix}_API_KEY`]
  if (apiKey === undefined || apiKey === '') throw new ConfigError(`${prefix}_API_KEY is required when ${prefix}_PROVIDER is configured`)
  if (model.length > 128) throw new ConfigError(`${prefix}_MODEL must be at most 128 characters`)
  const inputPrice = env[`${prefix}_INPUT_COST_MICROS_PER_MILLION_TOKENS`]
  const outputPrice = env[`${prefix}_OUTPUT_COST_MICROS_PER_MILLION_TOKENS`]
  return {
    provider: 'openai-compatible',
    baseUrl: parseModelBaseUrl(`${prefix}_BASE_URL`, baseUrl),
    model,
    apiKey,
    pricingConfigured: inputPrice !== undefined && inputPrice !== ''
      && outputPrice !== undefined && outputPrice !== '',
    inputCostMicrosPerMillionTokens: parseBoundedInteger(
      `${prefix}_INPUT_COST_MICROS_PER_MILLION_TOKENS`,
      inputPrice, 0, 0, 1_000_000_000_000,
    ),
    outputCostMicrosPerMillionTokens: parseBoundedInteger(
      `${prefix}_OUTPUT_COST_MICROS_PER_MILLION_TOKENS`,
      outputPrice, 0, 0, 1_000_000_000_000,
    ),
  }
}

function parseMimoTextAdapter(
  env: Record<string, string | undefined>,
): MimoTextSettings | undefined {
  const names = [
    'MEMORY_TEXT_MODEL_MIMO',
    'MEMORY_TEXT_BASE_URL_MIMO',
    'MEMORY_TEXT_API_KEY_MIMO',
  ] as const
  const values = { ...env }
  // Migrate the official legacy Batch URL to realtime. Custom legacy hosts
  // need an explicit new setting rather than an inferred destination.
  if (!values.MEMORY_TEXT_BASE_URL_MIMO && values.MEMORY_TEXT_BASE_URL_MIMO_BATCH) {
    const legacy = parseModelBaseUrl('MEMORY_TEXT_BASE_URL_MIMO_BATCH', values.MEMORY_TEXT_BASE_URL_MIMO_BATCH)
    if (legacy !== 'https://batch-api-cn.xiaomimimo.com/v1') {
      throw new ConfigError('MEMORY_TEXT_BASE_URL_MIMO is required to replace a custom legacy Batch URL')
    }
    values.MEMORY_TEXT_BASE_URL_MIMO = 'https://api.xiaomimimo.com/v1'
  }
  const configured = names.filter(name => values[name] !== undefined && values[name] !== '')
  if (configured.length === 0) return undefined
  for (const name of names) {
    if (values[name] === undefined || values[name] === '') {
      throw new ConfigError(`${name} is required when MiMo realtime text is configured`)
    }
  }
  const model = values.MEMORY_TEXT_MODEL_MIMO!
  if (model !== 'mimo-v2.6-flash') {
    throw new ConfigError('MEMORY_TEXT_MODEL_MIMO must be mimo-v2.6-flash')
  }
  const baseUrl = parseModelBaseUrl('MEMORY_TEXT_BASE_URL_MIMO', values.MEMORY_TEXT_BASE_URL_MIMO!)
  if (new URL(baseUrl).hostname.startsWith('batch-api-')) {
    throw new ConfigError('MEMORY_TEXT_BASE_URL_MIMO must use a realtime endpoint, not a Batch endpoint')
  }
  return {
    provider: 'mimo-realtime',
    baseUrl,
    model,
    apiKey: values.MEMORY_TEXT_API_KEY_MIMO!,
    thinking: 'disabled',
  }
}

function parseStringList(envName: string, raw: string | undefined, max: number): string[] {
  if (raw === undefined || raw.trim() === '') return []
  const items = raw.split(',').map(item => item.trim()).filter(item => item.length > 0)
  if (items.length === 0 || items.length > max) {
    throw new ConfigError(`${envName} must be a comma-separated list of at most ${max} entries`)
  }
  return items
}

function parseAllowedOrigins(raw: string | undefined): string[] {
  const items = parseStringList('MEMORY_ALLOWED_ORIGINS', raw, 32)
  for (const item of items) {
    let url: URL
    try {
      url = new URL(item)
    } catch {
      throw new ConfigError(`MEMORY_ALLOWED_ORIGINS entries must be absolute origins`)
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:')
      || (url.pathname !== '/' && url.pathname !== '')
      || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
      throw new ConfigError(`MEMORY_ALLOWED_ORIGINS entries must be bare http(s) origins`)
    }
  }
  return [...new Set(items.map(item => new URL(item).origin))]
}

function parseAllowedHosts(raw: string | undefined): string[] {
  const items = parseStringList('MEMORY_ALLOWED_HOSTS', raw, 32)
  for (const item of items) {
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/i.test(item)) {
      throw new ConfigError('MEMORY_ALLOWED_HOSTS entries must be host names with an optional port')
    }
  }
  return [...new Set(items.map(item => item.toLowerCase()))]
}

function parseUuidAllowlist(raw: string | undefined, name: string): string[] {
  const items = parseStringList(name, raw, 128)
  for (const item of items) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item)) {
      throw new ConfigError(name + ' entries must be UUIDs')
    }
  }
  return [...new Set(items.map(item => item.toLowerCase()))]
}

function parseTombstoneHmacKeys(raw: string | undefined): TombstoneHmacKey[] {
  if (raw === undefined || raw.trim() === '') return []
  const entries = raw.split(',').map(item => item.trim()).filter(item => item.length > 0)
  if (entries.length === 0 || entries.length > 16) {
    throw new ConfigError('MEMORY_TOMBSTONE_HMAC_KEYS must be a comma-separated list of at most 16 entries')
  }
  const keys: TombstoneHmacKey[] = []
  for (const entry of entries) {
    const separator = entry.indexOf('=')
    const version = separator === -1 ? '' : entry.slice(0, separator)
    const key = separator === -1 ? '' : entry.slice(separator + 1)
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(version)) {
      throw new ConfigError('MEMORY_TOMBSTONE_HMAC_KEYS entries must be version=key')
    }
    if (Buffer.byteLength(key, 'utf8') < 32) {
      throw new ConfigError('MEMORY_TOMBSTONE_HMAC_KEYS keys must be at least 32 bytes')
    }
    if (keys.some(existing => existing.version === version)) {
      throw new ConfigError('MEMORY_TOMBSTONE_HMAC_KEYS versions must be unique')
    }
    keys.push({ version, key })
  }
  return keys
}

export function loadSourceArchiveConfig(env:Record<string,string|undefined>=process.env):MemoryConfig['sourceArchive']{
  const directory=env.MEMORY_SHARED_ARCHIVE_DIRECTORY?.trim(),namespace=env.MEMORY_SHARED_ARCHIVE_NAMESPACE?.trim()
  if(Boolean(directory)!==Boolean(namespace)||directory&&!isAbsolute(directory)||namespace&&namespace.length>512)
    throw Error('source_archive_configuration_invalid')
  return directory&&namespace?{directory,namespace}:undefined
}

export function loadMemoryConfig(env: Record<string, string | undefined> = process.env): MemoryConfig {
  const sourceArchive=loadSourceArchiveConfig(env)
  const isProduction = env.NODE_ENV === 'production'
  const skill = loadSkillConfig(env)

  const mode = parseEnum('MEMORY_MODE', env.MEMORY_MODE, MODES, 'enabled')
  const logLevel = parseEnum('MEMORY_LOG_LEVEL', env.MEMORY_LOG_LEVEL, LOG_LEVELS, 'info')
  const sharedScopesMode = sharedScopesModeFromEnv(env)
  const codegraphMode = codegraphModeFromEnv(env)
  const wikiMode = wikiModeFromEnv(env)

  const databaseUrl = env.MEMORY_DATABASE_URL ?? ''
  const databaseNamespace=parseEnum('MEMORY_DATABASE_NAMESPACE',env.MEMORY_DATABASE_NAMESPACE,['memory'] as const,'memory')
  const installationAllowlist=parseUuidAllowlist(env.MEMORY_INSTALLATION_ALLOWLIST, 'MEMORY_INSTALLATION_ALLOWLIST')
  const sharedSourceProfile=env.MEMORY_SHARED_SOURCE_PROFILE
  if(sharedSourceProfile!==undefined && (sharedSourceProfile!=='personal-relay-only'||databaseNamespace!=='memory'||installationAllowlist.length<1||installationAllowlist.length>16))
    throw new ConfigError('MEMORY_SHARED_SOURCE_PROFILE requires personal-relay-only, memory namespace and 1..16 preserved installations')
  const relayUrl = parseHttpOrigin('MEMORY_RELAY_URL', env.MEMORY_RELAY_URL)
  const relayIssuer = parseHttpOrigin('MEMORY_RELAY_ISSUER', env.MEMORY_RELAY_ISSUER)

  if (env.MEMORY_PROVIDER_ID !== undefined
    && env.MEMORY_PROVIDER_ID !== MEMORY_PROVIDER_ID) {
    throw new ConfigError('MEMORY_PROVIDER_ID must be pocketctl-memory')
  }

  const providerClientId = env.MEMORY_PROVIDER_CLIENT_ID ?? ''
  const providerClientSecret = env.MEMORY_PROVIDER_CLIENT_SECRET ?? ''
  const hmacKey = env.MEMORY_HMAC_KEY ?? ''

  const workerIdRaw = env.MEMORY_WORKER_ID ?? 'memory-worker-1'
  if (workerIdRaw.length === 0 || workerIdRaw.length > MAX_WORKER_ID_LENGTH) {
    throw new ConfigError(`MEMORY_WORKER_ID must be 1..${MAX_WORKER_ID_LENGTH} characters`)
  }

  if (hmacKey !== '' && Buffer.byteLength(hmacKey, 'utf8') < MIN_HMAC_KEY_BYTES) {
    throw new ConfigError(`MEMORY_HMAC_KEY must be at least ${MIN_HMAC_KEY_BYTES} bytes`)
  }

  if (isProduction) {
    // Production fails closed on missing infrastructure configuration. The
    // messages name the variable only — never the (possibly partial secret)
    // value.
    for (const [name, value] of [
      ['MEMORY_DATABASE_URL', databaseUrl],
      ['MEMORY_RELAY_URL', relayUrl],
      ['MEMORY_RELAY_ISSUER', relayIssuer],
      ['MEMORY_PROVIDER_CLIENT_ID', providerClientId],
      ['MEMORY_PROVIDER_CLIENT_SECRET', providerClientSecret],
      ['MEMORY_HMAC_KEY', hmacKey],
    ] as const) {
      if (value === '') throw new ConfigError(`${name} is required in production`)
    }
    const requiredPhase4Bounds = [
      ...(codegraphMode !== 'off' ? [
        'MEMORY_CODEGRAPH_MAX_CONCURRENCY',
        'MEMORY_CODE_SNAPSHOT_RETENTION_DAYS',
      ] : []),
      ...(wikiMode !== 'off' ? [
        'MEMORY_WIKI_MAX_CONCURRENCY',
        'MEMORY_WIKI_MAX_PAGES',
        'MEMORY_WIKI_MAX_SECTIONS',
        'MEMORY_WIKI_MAX_SOURCE_CHARS',
      ] : []),
    ]
    for (const name of requiredPhase4Bounds) {
      if (env[name] === undefined || env[name] === '') {
        throw new ConfigError(`${name} is required when its Phase 4 feature is active in production`)
      }
    }
  }

  const textModelBase = parseModelAdapter(env, 'MEMORY_TEXT')
  let textModel: TextAdapterSettings | undefined
  if (textModelBase) {
    const thinking = env.MEMORY_TEXT_THINKING
    if (thinking !== undefined && thinking !== '' && thinking !== 'enabled' && thinking !== 'disabled') {
      throw new ConfigError('MEMORY_TEXT_THINKING must be one of enabled|disabled')
    }
    textModel = {
      ...textModelBase,
      ...(thinking === 'enabled' || thinking === 'disabled' ? { thinking } : {}),
    }
  }
  const mimoTextModel = parseMimoTextAdapter(env)
  const embeddingModelBase = parseModelAdapter(env, 'MEMORY_EMBEDDING')
  let embeddingModel: EmbeddingAdapterSettings | undefined
  if (embeddingModelBase) {
    if (env.MEMORY_EMBEDDING_DIMENSIONS === undefined || env.MEMORY_EMBEDDING_DIMENSIONS === '') {
      throw new ConfigError('MEMORY_EMBEDDING_DIMENSIONS is required when MEMORY_EMBEDDING_PROVIDER is configured')
    }
    const dimensions = parseBoundedInteger(
      'MEMORY_EMBEDDING_DIMENSIONS', env.MEMORY_EMBEDDING_DIMENSIONS, 0, 1, 4096,
    )
    embeddingModel = { ...embeddingModelBase, dimensions }
  }
  const configuredTombstoneHmacKeys = parseTombstoneHmacKeys(env.MEMORY_TOMBSTONE_HMAC_KEYS)
  if (isProduction && mode !== 'off' && configuredTombstoneHmacKeys.length === 0) {
    throw new ConfigError('MEMORY_TOMBSTONE_HMAC_KEYS is required when MEMORY_MODE is shadow or enabled in production')
  }
  const tombstoneHmacKeys = configuredTombstoneHmacKeys.length > 0
    ? configuredTombstoneHmacKeys
    : [{ version: 'legacy', key: hmacKey }]
  const providerBudget = parseProviderBudget(env)
  const wikiProviderBudget = parseWikiProviderBudget(env)
  const dbPoolMax = parseBoundedInteger('MEMORY_DB_POOL_MAX', env.MEMORY_DB_POOL_MAX, 12, 1, 64)
  const gitSync = loadGitSyncConfig(env)
  if (gitSync.mode !== 'off' && dbPoolMax < 2) {
    throw new ConfigError('MEMORY_DB_POOL_MAX must be at least 2 when Git is active')
  }
  // Skill holds a per-task advisory connection while transactions and failure
  // finalization acquire pool clients. Reject starvation instead of hanging.
  if (skill.mode !== 'off' && dbPoolMax < 3) {
    throw new ConfigError('MEMORY_DB_POOL_MAX must be at least 3 when Skill is active')
  }

  const dataRetention: SourceRetentionSettings = {
    mode: parseEnum('MEMORY_DATA_RETENTION_MODE', env.MEMORY_DATA_RETENTION_MODE, ['off', 'enabled'] as const, 'enabled'),
    bodyDays: parseBoundedInteger('MEMORY_SOURCE_BODY_RETENTION_DAYS', env.MEMORY_SOURCE_BODY_RETENTION_DAYS, 14, 14, 365),
    batchSize: parseBoundedInteger('MEMORY_DATA_RETENTION_BATCH_SIZE', env.MEMORY_DATA_RETENTION_BATCH_SIZE, 500, 1, 5000),
    intervalMs: parseBoundedInteger('MEMORY_DATA_RETENTION_INTERVAL_MS', env.MEMORY_DATA_RETENTION_INTERVAL_MS, 86400000, 1000, 604800000),
    reportDirectory: env.MEMORY_RETENTION_REPORT_DIRECTORY?.trim() || undefined,
  }
  const inboxRetention: InboxRetentionSettings = {
    mode: parseEnum('MEMORY_INBOX_RETENTION_MODE', env.MEMORY_INBOX_RETENTION_MODE, ['off', 'enabled'] as const, 'enabled'),
    bodyDays: parseBoundedInteger('MEMORY_INBOX_BODY_RETENTION_DAYS', env.MEMORY_INBOX_BODY_RETENTION_DAYS, 7, 1, 365),
    metadataDays: parseBoundedInteger('MEMORY_INBOX_METADATA_RETENTION_DAYS', env.MEMORY_INBOX_METADATA_RETENTION_DAYS, 14, 1, 365),
    batchSize: parseBoundedInteger('MEMORY_INBOX_RETENTION_BATCH_SIZE', env.MEMORY_INBOX_RETENTION_BATCH_SIZE, 500, 1, 5000),
    intervalMs: parseBoundedInteger('MEMORY_INBOX_RETENTION_INTERVAL_MS', env.MEMORY_INBOX_RETENTION_INTERVAL_MS, 60_000, 1000, 3_600_000),
  }
  if (inboxRetention.metadataDays <= inboxRetention.bodyDays) {
    throw new ConfigError('MEMORY_INBOX_METADATA_RETENTION_DAYS must exceed MEMORY_INBOX_BODY_RETENTION_DAYS')
  }

  return {
    maintenanceSchedule: dailyMaintenanceSchedule,
    failureRetention: failureRetentionSettings(env),
    sourceArchive,
    databaseNamespace,
    sharedSourceProfile,
    schemaStartup:parseEnum('MEMORY_SCHEMA_STARTUP',env.MEMORY_SCHEMA_STARTUP,['auto','verify','legacy-migrate'] as const,'auto'),
    dataRetention,
    inboxRetention,
    mode,
    delegatedPublishMode:parseEnum('MEMORY_DELEGATED_PUBLISH_MODE',env.MEMORY_DELEGATED_PUBLISH_MODE,['off','enabled'] as const,'off'),
    lifecycleMode:parseEnum('MEMORY_LIFECYCLE_MODE',env.MEMORY_LIFECYCLE_MODE,['off','shadow','enabled'] as const,'off'),
    personalAutoAcceptMode:parseEnum('MEMORY_PERSONAL_AUTO_ACCEPT_MODE',env.MEMORY_PERSONAL_AUTO_ACCEPT_MODE,['off','assist'] as const,'off'),
    reviewAutomationMode: parseEnum('MEMORY_REVIEW_AUTOMATION_MODE',env.MEMORY_REVIEW_AUTOMATION_MODE,['off','shadow','assist'] as const,'off'),
    skill,
    gitSync,
    sharedScopesMode,
    codegraphMode,
    wikiMode,
    codegraphMaxConcurrency: parseBoundedInteger(
      'MEMORY_CODEGRAPH_MAX_CONCURRENCY', env.MEMORY_CODEGRAPH_MAX_CONCURRENCY, 1, 1, 1,
    ),
    wikiMaxConcurrency: parseBoundedInteger(
      'MEMORY_WIKI_MAX_CONCURRENCY', env.MEMORY_WIKI_MAX_CONCURRENCY, 1, 1, 1,
    ),
    wikiMaxPages: parseBoundedInteger('MEMORY_WIKI_MAX_PAGES', env.MEMORY_WIKI_MAX_PAGES, 32, 1, 32),
    wikiMaxSections: parseBoundedInteger(
      'MEMORY_WIKI_MAX_SECTIONS', env.MEMORY_WIKI_MAX_SECTIONS, 256, 1, 256,
    ),
    wikiMaxSourceChars: parseBoundedInteger(
      'MEMORY_WIKI_MAX_SOURCE_CHARS', env.MEMORY_WIKI_MAX_SOURCE_CHARS, 200_000, 1, 200_000,
    ),
    codeSnapshotRetentionDays: parseBoundedInteger(
      'MEMORY_CODE_SNAPSHOT_RETENTION_DAYS', env.MEMORY_CODE_SNAPSHOT_RETENTION_DAYS, 30, 1, 365,
    ),
    port: parseBoundedInteger('MEMORY_PORT', env.MEMORY_PORT, 8090, 1, 65535),
    apiBind: parseEnum('MEMORY_API_BIND', env.MEMORY_API_BIND, METRICS_BINDS, 'all'),
    metricsPort: parseBoundedInteger('MEMORY_METRICS_PORT', env.MEMORY_METRICS_PORT, 8091, 1, 65535),
    metricsBind: parseEnum('MEMORY_METRICS_BIND', env.MEMORY_METRICS_BIND, METRICS_BINDS, 'loopback'),
    databaseUrl,
    dbPoolMax,
    relayUrl,
    relayIssuer,
    providerId: MEMORY_PROVIDER_ID,
    providerVersion: env.MEMORY_PROVIDER_VERSION ?? '0.1.0',
    providerClientId,
    providerClientSecret,
    workerId: workerIdRaw,
    pollIntervalMs: parseBoundedInteger('MEMORY_POLL_INTERVAL_MS', env.MEMORY_POLL_INTERVAL_MS, 1000, 100, 3_600_000),
    httpTimeoutMs: parseBoundedInteger('MEMORY_HTTP_TIMEOUT_MS', env.MEMORY_HTTP_TIMEOUT_MS, 10_000, 1000, 120_000),
    jobLeaseMs: parseBoundedInteger('MEMORY_JOB_LEASE_MS', env.MEMORY_JOB_LEASE_MS, 30_000, 1000, 600_000),
    compileBatchIntervalMs: parseBoundedInteger(
      'MEMORY_COMPILE_BATCH_INTERVAL_MS', env.MEMORY_COMPILE_BATCH_INTERVAL_MS, 300_000, 0, 3_600_000,
    ),
    episodeStabilizationMs: parseBoundedInteger(
      'MEMORY_EPISODE_STABILIZATION_MS', env.MEMORY_EPISODE_STABILIZATION_MS, 30_000, 0, 3_600_000,
    ),
    extractionDebounceMs: parseBoundedInteger(
      'MEMORY_EXTRACTION_DEBOUNCE_MS', env.MEMORY_EXTRACTION_DEBOUNCE_MS, 120_000, 0, 3_600_000,
    ),
    extractionMaxRunsPerEpisode: parseBoundedInteger(
      'MEMORY_EXTRACTION_MAX_RUNS_PER_EPISODE', env.MEMORY_EXTRACTION_MAX_RUNS_PER_EPISODE, 1, 1, 100,
    ),
    extractionNotBefore: parseUtcTimestamp('MEMORY_EXTRACTION_NOT_BEFORE', env.MEMORY_EXTRACTION_NOT_BEFORE),
    hmacKey,
    logLevel,
    isProduction,
    textModel,
    mimoTextModel,
    embeddingModel,
    providerBudget,
    wikiProviderBudget,
    modelTimeoutMs: parseBoundedInteger('MEMORY_MODEL_TIMEOUT_MS', env.MEMORY_MODEL_TIMEOUT_MS, 30_000, 1000, 300_000),
    recallEmbeddingTimeoutMs: parseBoundedInteger(
      'MEMORY_RECALL_EMBEDDING_TIMEOUT_MS', env.MEMORY_RECALL_EMBEDDING_TIMEOUT_MS, 2_000, 100, 60_000,
    ),
    extractionMaxChars: parseBoundedInteger(
      'MEMORY_EXTRACTION_MAX_CHARS', env.MEMORY_EXTRACTION_MAX_CHARS, 200_000, 10_000, 2_000_000,
    ),
    allowedOrigins: parseAllowedOrigins(env.MEMORY_ALLOWED_ORIGINS),
    allowedHosts: parseAllowedHosts(env.MEMORY_ALLOWED_HOSTS),
    compactSnapshotInstallations: parseUuidAllowlist(env.MEMORY_COMPACT_SNAPSHOT_INSTALLATIONS, 'MEMORY_COMPACT_SNAPSHOT_INSTALLATIONS'),
    projectionScanJobIds: parseUuidAllowlist(env.MEMORY_PROJECTION_SCAN_JOB_IDS, 'MEMORY_PROJECTION_SCAN_JOB_IDS'),
    projectionScanInstallations: parseUuidAllowlist(env.MEMORY_PROJECTION_SCAN_INSTALLATIONS, 'MEMORY_PROJECTION_SCAN_INSTALLATIONS'),
    pageDerivedWriteInstallations: parseUuidAllowlist(env.MEMORY_PAGE_DERIVED_WRITE_INSTALLATIONS, 'MEMORY_PAGE_DERIVED_WRITE_INSTALLATIONS'),
    installationAllowlist,
    tombstoneHmacKeys,
  }
}

export type SharedScopesMode = 'off' | 'shadow' | 'enabled'

/**
 * Shared Phase 4 work is fenced by the stricter of the feature and shared
 * scope modes. Personal work is governed only by the feature mode. Context
 * delivery remains a separate Phase 2/3 decision and is never enabled here.
 */
export function phase4ModeForScope(
  featureMode: SharedScopesMode,
  sharedScopesMode: SharedScopesMode,
  ownerScopeKind: 'personal' | 'shared',
): SharedScopesMode {
  if (ownerScopeKind === 'personal') return featureMode
  const rank: Record<SharedScopesMode, number> = { off: 0, shadow: 1, enabled: 2 }
  return rank[featureMode] <= rank[sharedScopesMode] ? featureMode : sharedScopesMode
}

/**
 * CodeGraph is enabled by default. Repository uploads still require explicit
 * account authorization; shared scopes are additionally gated by their mode.
 * This does not enable Wiki generation or change model-provider settings.
 */
export function codegraphModeFromEnv(
  env: Record<string, string | undefined> = process.env,
): SharedScopesMode {
  const raw = env.MEMORY_CODEGRAPH_MODE?.trim() ?? ''
  if (!raw) return 'enabled'
  if (raw !== 'off' && raw !== 'shadow' && raw !== 'enabled') {
    throw new Error(`invalid MEMORY_CODEGRAPH_MODE value: ${raw} (expected off | shadow | enabled)`)
  }
  return raw
}

export function wikiModeFromEnv(
  env: Record<string, string | undefined> = process.env,
): SharedScopesMode {
  const raw = env.MEMORY_WIKI_MODE?.trim() ?? ''
  if (!raw) return 'off'
  if (raw !== 'off' && raw !== 'shadow' && raw !== 'enabled') {
    throw new Error(`invalid MEMORY_WIKI_MODE value: ${raw} (expected off | shadow | enabled)`)
  }
  return raw
}

export function sharedScopesModeFromEnv(
  env: Record<string, string | undefined> = process.env,
): SharedScopesMode {
  const raw = env.MEMORY_SHARED_SCOPES?.trim() ?? ''
  if (!raw) return 'off'
  if (raw !== 'off' && raw !== 'shadow' && raw !== 'enabled') {
    throw new Error(`invalid MEMORY_SHARED_SCOPES value: ${raw} (expected off | shadow | enabled)`)
  }
  return raw
}
