# Where the brief and Orca's real plugin API differ

| Brief says | Orca 1.4.288 really has | What the plugin does |
| --- | --- | --- |
| `manifestVersion: 1` | Format 2 is required for new plugins and for `.ts` entries | `manifestVersion: 2`, `pluginApi: 1` |
| `contributes.skills` injects a skill into every agent session | `skills` is reserved and must stay an empty array | Ships `skills/gif-proof/SKILL.md`; `orca-gif-proof install-skill` copies it to a worktree or to the user's agent skill folders |
| A capability for running local CLI commands (`orca screenshot`, `ffmpeg`) | No such capability; a `trusted-worker` is a Node process with the user's access | `execution: "trusted-worker"` |
| A capability for filesystem access in the active worktree | No such capability; same as above | Worker reads the worktree path from `workspace.list` (`workspace:read`) |
| Workspace and agent lifecycle events | `workspace.changed`, `workspace.created`, `workspace.removed` (`workspace:read`), `agent.status.changed` (`agent:read`) | Subscribes to `workspace.changed` and `agent.status.changed` to refresh the gallery |
| `orca computer` screenshot fallback | On Linux the provider reports `screenshot=false` | Fallback is `orca plugin shot <plugin> --window` (the Orca window), or `snap --file <png>` |
| "Open in Orca Viewer" | `editor.open` (`workspace:write`) opens a workspace file in an editor tab | Opens the GIF with `editor.open` |
