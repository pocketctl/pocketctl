import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

export async function readPrivateJson(path: string, limit: number, code: string): Promise<any> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || (before.mode & 0o077n) !== 0n ||
      (process.getuid && before.uid !== BigInt(process.getuid())) || before.size > BigInt(limit)) {
      throw new Error(code)
    }
    const bytes = Buffer.alloc(Number(before.size) + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    const after = await file.stat({ bigint: true })
    if (size !== Number(before.size) || after.size !== before.size ||
      after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) throw new Error(code)
    try {
      return JSON.parse(bytes.toString('utf8', 0, size))
    } catch {
      throw new Error('invalid_maintenance_json')
    }
  } finally {
    await file.close()
  }
}
