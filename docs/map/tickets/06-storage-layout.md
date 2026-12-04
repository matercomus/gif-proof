# Storage layout

Type: grilling, resolved alone

## Question

Where do sessions, frames, GIFs and their metadata live, and how does the panel learn of
changes the CLI makes from an agent's terminal?

## Resolution

```
<worktree>/.orca/gif-proofs/
  .gitignore                 "*": the folder ignores itself
  active.json                { sessionId } while a session records
  <session-id>/session.json  frames so far: file, label, time, source
  <session-id>/frame-001.png raw frames, removed by finish
  <name>.gif                 the proof
  <name>.json                sidecar: id, createdAt, worktree, branch, frames, bytes, labels
```

The file system is the only shared state. The CLI writes it; the worker watches the folder
(`fs.watch`, plus a rescan on `workspace.changed` and `agent.status.changed`) and posts
`proofs.changed` to open panels. The worker keeps nothing in memory that a restart loses.

Why: an agent's terminal cannot call a plugin worker, but both can reach the worktree.
