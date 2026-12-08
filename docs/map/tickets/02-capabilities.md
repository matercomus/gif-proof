# Plugin access

- `workspace:read` identifies the focused workspace and lets the gallery refresh on workspace changes.
- `workspace:write` allows `editor.open` to open an exported GIF in the workspace.
- `agent:read` lets the gallery refresh when agent activity changes.

The trusted worker runs FFmpeg and reads and writes local files as the user running Orca. The manifest grants describe the host APIs it can call.
