import { parentPort, workerData } from 'node:worker_threads'
import { getProviderDefinition, inspectProvider } from './providers.mjs'

// Resolve the fixed command and arguments from the Host's own catalog.
if (parentPort && (workerData === 'codex' || workerData === 'claude')) {
  parentPort.postMessage(await inspectProvider(getProviderDefinition(workerData)))
}
