# Module layout

Type: grilling, resolved alone with the codebase-design skill

## Question

The CLI and the worker both manage proof sessions. How is the code split so the session
manager is tested once, without Orca or ffmpeg?

## Resolution

```
orca-plugin.json
bin/orca-gif-proof        Node shim: runs src/cli.ts
src/core/proof-store.ts   the deep module: start, snap, finish, list, remove, preflight
src/core/ffmpeg.ts        internal: caption filter and two-pass GIF arguments
src/core/capture.ts       internal: the three capture sources
src/core/skill-install.ts copies skills/gif-proof into agent skill folders
src/cli.ts                argument parsing over ProofStore
src/worker.ts             Orca worker: panel requests, commands, events, file watch
src/protocol.ts           panel <-> worker contract
src/panel.*               the "GIF Proofs" panel
skills/gif-proof/SKILL.md the agent skill
```

`ProofStore` is the one interface callers and tests cross. It takes `{ root, run, now }`:
`run(cmd, args)` executes a command and is the only seam. Two adapters exist: the real
`child_process` one and a fake in tests, so the seam is real. Capture and ffmpeg argument
building stay internal to the module.

No build step and no npm dependencies: Orca transpiles `.ts` as written, and Node 22.18+
runs the CLI with built-in type stripping (erasable syntax only, explicit `.ts` imports).
