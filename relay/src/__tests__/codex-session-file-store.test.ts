import { beforeEach, expect, it, vi } from 'vitest'
import { privateStore } from '../session-files/store.js'

const oss = vi.hoisted(() => ({
  put: vi.fn(),
  get: vi.fn(),
  delete: vi.fn(),
  construct: vi.fn(),
  builder: vi.fn(),
  withRoleName: vi.fn(),
  withDisableIMDSv1: vi.fn(),
  build: vi.fn(),
  getCredentials: vi.fn(),
}))

vi.mock('ali-oss', () => ({
  default: class {
    constructor(options: unknown) { oss.construct(options) }
    put = oss.put
    get = oss.get
    delete = oss.delete
  },
}))

vi.mock('@alicloud/credentials', () => ({ ECSRAMRoleCredentialsProvider: { builder: oss.builder } }))

const env = {
  RELAY_CODEX_SESSION_FILES: 'on',
  RELAY_CODEX_FILES_OSS_BUCKET: 'fixture-session-files',
  RELAY_CODEX_FILES_OSS_REGION: 'oss-cn-beijing',
}

const keys = {
  RELAY_CODEX_FILES_OSS_ACCESS_KEY_ID: 'fixture-id',
  RELAY_CODEX_FILES_OSS_ACCESS_KEY_SECRET: 'fixture-key',
}

const role = { RELAY_CODEX_FILES_OSS_ROLE: 'fixture-role' }

beforeEach(() => {
  vi.resetAllMocks()
  oss.builder.mockReturnValue(oss)
  oss.withRoleName.mockReturnValue(oss)
  oss.withDisableIMDSv1.mockReturnValue(oss)
  oss.build.mockReturnValue(oss)
})

it('uses the dedicated RAM user over HTTPS on the internal endpoint for put, get and delete', async () => {
  const body = Buffer.from('fixture markdown')
  oss.get.mockResolvedValue({ content: body })
  const store = privateStore({ ...env, ...keys })!
  await store.put('file', body)
  expect(await store.get('file')).toBe(body)
  await store.delete('file')

  expect(oss.builder).not.toHaveBeenCalled()
  expect(oss.construct).toHaveBeenCalledTimes(1)
  const [options] = oss.construct.mock.calls[0]
  expect(options).toMatchObject({
    bucket: env.RELAY_CODEX_FILES_OSS_BUCKET,
    region: env.RELAY_CODEX_FILES_OSS_REGION,
    internal: true,
    secure: true,
    authorizationV4: true,
    accessKeyId: keys.RELAY_CODEX_FILES_OSS_ACCESS_KEY_ID,
    accessKeySecret: keys.RELAY_CODEX_FILES_OSS_ACCESS_KEY_SECRET,
  })
  expect(options).not.toHaveProperty('stsToken')
  expect(oss.put).toHaveBeenCalledWith('v1/file', body, {
    headers: {
      'x-oss-object-acl': 'private',
      'x-oss-server-side-encryption': 'AES256',
      'Content-Type': 'application/octet-stream',
    },
  })
  expect(oss.get).toHaveBeenCalledWith('v1/file')
  expect(oss.delete).toHaveBeenCalledWith('v1/file')
})

it('keeps ECS role credentials in read mode and requires a session token', async () => {
  oss.getCredentials.mockResolvedValueOnce({
    accessKeyId: 'role-id', accessKeySecret: 'role-key', securityToken: 'role-token',
  }).mockResolvedValueOnce({ accessKeyId: 'role-id', accessKeySecret: 'role-key' })
  const store = privateStore({ ...env, ...role, RELAY_CODEX_SESSION_FILES: 'read' })!
  await store.delete('old')
  expect(oss.withRoleName).toHaveBeenCalledWith('fixture-role')
  expect(oss.withDisableIMDSv1).toHaveBeenCalledWith(true)
  expect(oss.construct).toHaveBeenCalledWith(expect.objectContaining({ stsToken: 'role-token' }))
  await expect(store.delete('old')).rejects.toThrow('Missing file credentials')
  expect(oss.delete).toHaveBeenCalledTimes(1)
})

it('rejects missing, half-configured and mixed credentials without initializing a provider', () => {
  for (const credentials of [
    {},
    { RELAY_CODEX_FILES_OSS_ACCESS_KEY_ID: 'fixture-id' },
    { RELAY_CODEX_FILES_OSS_ACCESS_KEY_SECRET: 'fixture-key' },
  ]) {
    expect(() => privateStore({ ...env, ...credentials })).toThrow('complete AccessKey pair')
  }
  for (const credentials of [{ ...role, RELAY_CODEX_FILES_OSS_ACCESS_KEY_ID: 'fixture-id' }, { ...role, ...keys }]) {
    expect(() => privateStore({ ...env, ...credentials })).toThrow('mutually exclusive')
  }
  expect(oss.builder).not.toHaveBeenCalled()
  expect(oss.construct).not.toHaveBeenCalled()
})

it('still disables the store by default and rejects the release bucket in AccessKey mode', () => {
  expect(privateStore({})).toBeUndefined()
  expect(() => privateStore({ ...env, ...keys, RELAY_CODEX_FILES_OSS_BUCKET: 'pocketctl-daemon' }))
    .toThrow('Dedicated session file OSS bucket and region required')
  expect(oss.construct).not.toHaveBeenCalled()
})
