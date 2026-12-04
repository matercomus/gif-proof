# Capabilities

Type: research (AFK)

## Question

The brief asks for capabilities to run local commands, reach the worktree's files and hear
workspace and agent events. Which real capabilities cover that, at the least authority?

## Resolution

- `workspace:read`: focused workspace (`workspace.readContext`), its path
  (`workspace.list`), and the `workspace.changed` event.
- `workspace:write`: `editor.open`, for "Open in Orca Viewer".
- `agent:read`: `agent.status.changed`, so the gallery refreshes when an agent finishes.

Why: running `ffmpeg` and `orca screenshot` and writing files are not capabilities; the
`trusted-worker` profile already runs as a Node process with the user's access. Nothing
else (terminal, notifications, storage) is needed for the MVP, so it is not requested.
