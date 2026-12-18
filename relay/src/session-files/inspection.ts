import { Worker, workerData, parentPort } from 'node:worker_threads'
import { FileError, inspectContent } from './content.js'

if (parentPort && workerData?.kind === 'sessionFile') {
  const port = parentPort
  inspectContent(workerData.meta, Buffer.from(workerData.body)).then(
    (data) => port.postMessage({ data }),
    (error) => port.postMessage({ error: error instanceof FileError ? error.code : 'unsafe' }),
  )
}

// Do not parse files, decompress pixels or scan regexes on the Relay event loop.
export const isolatedInspection: typeof inspectContent = (meta, body) =>
  new Promise((resolve, reject) => {
    const data = { kind: 'sessionFile', meta, body }
    const options = { workerData: data, resourceLimits: { maxOldGenerationSizeMb: 112, stackSizeMb: 4 } }
    const worker = import.meta.url.endsWith('.ts')
      ? new Worker(
          `require('tsx/cjs');require(` +
            JSON.stringify(decodeURIComponent(new URL(import.meta.url).pathname)) +
            ')',
          { ...options, eval: true },
        )
      : new Worker(new URL(import.meta.url), options)
    const timeout = setTimeout(() => finish('timeout'), 12000)
    let done = false
    function finish(error?: string, b?: Uint8Array) {
      if (done) return
      done = true
      clearTimeout(timeout)
      void worker.terminate()
      if (error || !b) reject(new FileError(error ?? 'unsafe', 422))
      else resolve(Buffer.from(b))
    }
    worker.once('message', (m) => finish(m.error, m.data))
    worker.once('error', () => finish('unsafe'))
    worker.once('exit', () => finish('unsafe'))
  })
