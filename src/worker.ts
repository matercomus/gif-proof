// The plugin's worker: Orca calls the default export once when the worker starts.
// The logic lives in worker-app.ts; this file only wires the real proof store. It is imported
// lazily so a store that fails to load shows as an error in the panel instead of a dead worker.
import { createWorker, findOrcaCli } from './worker-app.ts'

import { fileURLToPath } from 'node:url'

// Orca starts workers without its CLI on PATH. The store's background recorder is a separate
// process that inherits this environment and reads ORCA_CLI_COMMAND, so name the shim here;
// without it every automatic capture fails with "command not found".
const orcaCli = findOrcaCli()
if (orcaCli) process.env.ORCA_CLI_COMMAND = orcaCli

const worker = createWorker({
  loadStore: () => import('./core/proof-store.ts'),
  orcaBin: orcaCli ?? null,
  // Development overrides (debug.config) survive the restarts that saves in this folder cause.
  configFile: fileURLToPath(new URL('../.orca/dev-config.json', import.meta.url))
})

export default worker.activate
export const deactivate = worker.deactivate
