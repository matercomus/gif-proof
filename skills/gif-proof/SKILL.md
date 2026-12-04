---
name: gif-proof
description: Records a captioned GIF proof of visible work in Orca with the orca-gif-proof CLI. Use when you finish a UI change, a frontend bug fix or a browser workflow, before you write your summary.
---
<!-- cli-path -->Run the CLI as `orca-gif-proof`.

# GIF proof

A **proof** is a short captioned GIF of your work: the state before you act, each action, and the result. The user watches it in Orca's GIF Proofs panel instead of re-running your work, so each frame must show what its label claims.

## Steps

1. **Start.** Run `orca-gif-proof start`. Done when it prints a session id. `session_active` means an earlier session still records: `finish` it when it is yours, otherwise `start --force` replaces it.
2. **Frame each key action.** For every `orca goto`, `orca click` or `orca fill` the claim rests on: snap, act, wait until the page shows the new state (`orca wait` or a fresh `orca snapshot`), snap again. Label each frame with a short past-tense step: "Opened sign-in page", "Clicked Sign in", "Dashboard loaded". The label is drawn under the frame with its step number and the time.
   Done when the frames, read in order, tell the whole claim: starting state, each action, final result. `orca-gif-proof status` lists them.
3. **Finish.** Run `orca-gif-proof finish`. Done when it prints the GIF path and a Markdown embed line. Exit code 3 means ffmpeg is missing: relay the install hint it prints to the user and let them install it. The frames stay on disk, so `finish` works once ffmpeg is there.
4. **Attach.** Put the GIF path and the embed line in your summary. The path is local to this worktree: say so, because GitHub renders the image only once the GIF is committed or uploaded. For a pull request, `finish --out docs/proofs/<name>.gif` also copies the GIF to that tracked path and points the embed at it.

## Example

A fix to the sign-in redirect, proved in the worktree's Orca browser tab:

```sh
orca-gif-proof start
orca goto --url http://localhost:3000/sign-in
orca-gif-proof snap --label "Opened sign-in page"
orca fill --element @e2 --value "demo@example.com"
orca-gif-proof snap --label "Filled the email"
orca click --element @e3
orca wait --text "Dashboard"
orca-gif-proof snap --label "Signed in: dashboard loaded"
orca-gif-proof finish
```

## What a frame captures

- By default, the worktree's active Orca browser tab. With no tab open, the Orca window.
- `snap --source window`: the Orca window, for a terminal run or Orca's own UI.
- `snap --file <image>`: an image you made another way.

`orca-gif-proof --help` lists every command and option; each takes `--json`.
