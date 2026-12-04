---
name: gif-proof
description: Records a captioned GIF proof of visible work in Orca with the orca-gif-proof CLI. Use when you finish a UI change, a frontend bug fix or a browser workflow, before you write your summary.
---
<!-- cli-path -->Run the CLI as `orca-gif-proof`.

# GIF proof

A **proof** is a short captioned GIF of your work: the state before you act, each action, and the result. The user watches it in Orca's GIF Proofs panel instead of re-running your work, so each frame must show what its label claims.

## Steps

1. **Start.** Run `orca-gif-proof start`. It returns at once and a recorder keeps running in the background: it captures a frame every time the picture changes, so you take no screenshots yourself. Done when it prints a session id. `session_active` means an earlier session still records: `finish` it when it is yours, otherwise `start --force` replaces it.
2. **Do the work on screen.** Drive the page with `orca goto`, `orca click` and `orca fill` as usual, and let each result appear (`orca wait` or a fresh `orca snapshot`) before the next action, so the recorder sees it. At a moment the claim rests on, name it: `orca-gif-proof snap --label "Dashboard loaded"` adds a frame with that caption, a short past-tense step.
   Done when `orca-gif-proof status` lists frames for the starting state, each action and the final result.
3. **Finish.** Run `orca-gif-proof finish`. It stops the recorder and builds the GIF. Done when it prints the GIF path and a Markdown embed line. Exit code 3 means ffmpeg is missing: relay the install hint it prints to the user and let them install it. The frames stay on disk, so `finish` works once ffmpeg is there.
4. **Attach.** Put the GIF path and the embed line in your summary. The path is local to this worktree: say so, because GitHub renders the image only once the GIF is committed or uploaded. For a pull request, `finish --out docs/proofs/<name>.gif` also copies the GIF to that tracked path and points the embed at it.

## Example

A fix to the sign-in redirect, proved in the worktree's Orca browser tab:

```sh
orca-gif-proof start
orca goto --url http://localhost:3000/sign-in
orca fill --element @e2 --value "demo@example.com"
orca click --element @e3
orca wait --text "Dashboard"
orca-gif-proof snap --label "Signed in: dashboard loaded"
orca-gif-proof finish
```

## What a frame captures

- By default, the worktree's active Orca browser tab. With no tab open, the Orca window.
- `start --source window`: record the Orca window, for a terminal run or Orca's own UI.
- `start --video`: also record real video at 30 frames a second. Use it when the claim is about motion: an animation, a transition, a hover or scroll effect. It records the Orca window, so it works only while the tab is visible on screen; when it is not, `start` says so and the proof is built from still frames.
- `start --manual`: no recorder; frames only when you run `snap`.
- `snap --file <image>`: add an image you made another way.

`orca-gif-proof --help` lists every command and option; each takes `--json`.
