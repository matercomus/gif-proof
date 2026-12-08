# Storage layout

## Question

Where do sessions, frames, GIFs and their metadata live, and how does the panel learn of
changes the CLI makes from an agent's terminal?

## Resolution

```
<project>/.gif-proofs/
  .gitignore                 "*": the folder ignores itself
  active.json                { sessionId } while a session records
  <session-id>/session.json  frames so far: file, label, time, source
  <session-id>/frame-001.png raw frames, removed by finish
  <name>.gif                 the proof
  <name>.json                sidecar: id, createdAt, worktree, branch, frames, bytes, labels
```

New projects use `.gif-proofs/`. Existing `.orca/gif-proofs/` directories are reused in
place: sessions, history and sidecars are not migrated or merged. If both directories exist,
a valid active session selects its directory; when both have active sessions, or neither
does, legacy storage takes precedence. A detached recorder resolves its explicit session ID
in either directory, so creating the other layout cannot detach it from its recording.
Merely having `.orca/` for unrelated settings does not select legacy proof storage.

`src/core/storage.ts` centralizes runtime resolution for CLI stores and the worker cache and
watcher. Browser-safe identifiers in `src/core/proof-paths.ts` let the panel recognize both
internal embed paths without labelling either as an additional export copy. Older sidecars
without an embed path fall back to their recorded copy or the selected store's actual path.

The file system is the only shared state. The CLI writes it; the worker watches both storage folders
(`fs.watch`, plus a rescan on `workspace.changed` and `agent.status.changed`) and posts
`proofs.changed` to open panels. Parent directory watches detect creation, removal and
fallback. Watching the nonselected store catches older clients starting a session there.
Directory device/inode identity is checked when rearming, so replacing a directory at the
same path replaces its watcher too. Parent events with known unrelated filenames are
discarded before storage resolution; missing filenames retain a conservative rescan.
Unrelated project edits do not trigger a panel refresh. The worker keeps nothing
in memory that a restart loses.

Why: an agent's terminal cannot call a plugin worker, but both can reach the worktree.
