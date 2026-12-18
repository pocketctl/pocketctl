import OSS from 'ali-oss'
import { ECSRAMRoleCredentialsProvider } from '@alicloud/credentials'
import type { ObjectStore } from './service.js'

export function privateStore(env = process.env): ObjectStore | undefined {
  if (!['on', 'read'].includes(env.RELAY_CODEX_SESSION_FILES ?? '')) return
  const bucket = env.RELAY_CODEX_FILES_OSS_BUCKET,
    region = env.RELAY_CODEX_FILES_OSS_REGION,
    role = env.RELAY_CODEX_FILES_OSS_ROLE
  if (
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    bucket === 'pocketctl-daemon' ||
    !region ||
    !/^oss-[a-z0-9-]+$/.test(region) ||
    !role
  )
    throw new Error('Dedicated session file OSS bucket, region and role required')
  const provider = ECSRAMRoleCredentialsProvider.builder().withRoleName(role).withDisableIMDSv1(true).build()
  const client = async () => {
    const { accessKeyId, accessKeySecret, securityToken } = await provider.getCredentials()
    if (!securityToken) throw new Error('Missing file credentials')
    return new OSS({
      bucket,
      region,
      internal: true,
      secure: true,
      authorizationV4: true,
      timeout: 15000,
      accessKeyId,
      accessKeySecret,
      stsToken: securityToken,
      refreshSTSToken: async () => ({ accessKeyId, accessKeySecret, stsToken: securityToken }),
    })
  }
  const name = (k: string) => 'v1/' + k
  return {
    async put(k, body) {
      await (
        await client()
      ).put(name(k), body, {
        headers: {
          'x-oss-object-acl': 'private',
          'x-oss-server-side-encryption': 'AES256',
          'Content-Type': 'application/octet-stream',
        },
      })
    },
    async get(k) {
      return (await (await client()).get(name(k))).content as Buffer
    },
    async delete(k) {
      try {
        await (await client()).delete(name(k))
      } catch (error) {
        if ((error as { code?: string }).code !== 'NoSuchKey') throw error
      }
    },
  }
}
