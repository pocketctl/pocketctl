import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { readPrivateJson } from '../migrations/shared-source/private-input.js'

test('reads a bounded private regular file and rejects symlinks and public inputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'private-maintenance-'))
  try {
    const file = join(root, 'input.json')
    const link = join(root, 'link.json')
    const data = '{"fixture":true}'
    await writeFile(file, data, { mode: 0o600 })
    await symlink(file, link)
    await expect(readPrivateJson(file, data.length, 'invalid_input')).resolves.toEqual({ fixture: true })
    await expect(readPrivateJson(link, 1024, 'invalid_input')).rejects.toThrow()
    await expect(readPrivateJson(root, 1024, 'invalid_input')).rejects.toThrow('invalid_input')
    await expect(readPrivateJson(file, data.length - 1, 'invalid_input')).rejects.toThrow('invalid_input')
    await writeFile(file, '{invalid}')
    await expect(readPrivateJson(file, 1024, 'invalid_input')).rejects.toThrow('invalid_maintenance_json')
    await chmod(file, 0o644)
    await expect(readPrivateJson(file, 1024, 'invalid_input')).rejects.toThrow('invalid_input')
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})
