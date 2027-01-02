// Node 22.18+, from a private host-side test directory. Never accepts bodies.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileVersion, assertFileVersion} from '../../../relay/src/agent-integration/review-files.ts'

const samples = process.argv.slice(2)
assert.ok(samples.length)
for (const file of samples) {
  const packet = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(packet).sort(), ['manifest', 'version'])
  const {manifest, version} = packet
  assert.equal(fileVersion(manifest), version)
  const snapshot = {...manifest, version}
  assertFileVersion(snapshot, snapshot)
  const next = {...manifest, head: manifest.head === 'a'.repeat(40) ? 'b'.repeat(40) : 'a'.repeat(40)}
  assert.throws(() => assertFileVersion(snapshot, {...next, version:fileVersion(next)}))
  assert.throws(() => assertFileVersion(snapshot, null))
  console.log(manifest.head, manifest.files.length, version, 'current / changed HEAD / missing OK')
}
