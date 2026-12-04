# Capture sources

Type: research (AFK)

## Question

Where does `snap` get a PNG from? The brief names `orca screenshot --worktree active` with
an `orca computer` fallback.

## Resolution

`snap --source auto|browser|window|file`, default `auto`:

1. `browser`: `orca screenshot --worktree <sel> --json`, the worktree's active browser tab.
2. `window`: `orca plugin shot local.agent-gif-proof --window --out <png>`, the whole Orca
   window, for terminal and UI proofs. Used by `auto` when no browser tab exists.
3. `file`: `snap --file <png>` copies an image the agent made another way.

Why: `orca computer capabilities` on this Linux host reports `screenshot=false`, so the
brief's fallback cannot capture. `plugin shot --window` captures Orca itself without raising
the window; it needs the plugin loaded and running.
