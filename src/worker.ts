import type { OrcaWorkerApi } from 'orca/worker'
import { readFileSync } from 'node:fs'
import { hello } from './core/hello.ts'

export default function activate(orca: OrcaWorkerApi): void {
  orca.log(hello())
  orca.panels.handle('spike.gif', async () => {
    const bytes = readFileSync('/tmp/claude-1000/-home-matt-orca-workspaces-orca-agent-gif-proof-penguin/8d7e6083-9016-4f1b-95cb-465debbff52c/scratchpad/spike.gif')
    return { b64: bytes.toString('base64') }
  })
  orca.panels.handle('spike.ctx', async () => {
    const ctx = await orca.host.call('workspace.readContext')
    const list = await orca.host.call('workspace.list')
    return { ctx, n: list.workspaces.length, match: list.workspaces.find((w) => w.id === ctx?.workspaceId) ?? null }
  })
  for (const id of ['proof.start', 'proof.snap', 'proof.finish']) orca.commands.register(id, () => `stub ${id}`)
  orca.events.on('workspace.changed', () => {})
  orca.events.on('agent.status.changed', () => {})
}
