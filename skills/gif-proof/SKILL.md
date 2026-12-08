---
name: gif-proof
description: Records a captioned GIF proof of visible work in Orca with the orca-gif-proof CLI. Use when you finish a UI change, a frontend bug fix or a browser workflow, before you write your summary.
---
<!-- cli-path -->Run the CLI as `orca-gif-proof`.

# GIF proof

A **proof** is a short captioned GIF of your work that plays like a screen recording: the cursor glides to each target, clicks ripple, text types in, pages scroll and transitions animate. The user watches it in Orca's GIF Proofs panel instead of re-running your work, so it must show what its captions claim.

## Steps (smooth, the default)

1. **Start.** Run `orca-gif-proof start --url <page>`, for example `--url http://localhost:3000/sign-in`. It opens the page in a headless Chrome and records it at up to 30 frames a second. Done when it prints a session id. `session_active` means an earlier session still records: `finish` it when it is yours, otherwise add `--force`.
2. **Drive the page with `act`.** Use these commands instead of `orca goto`, `click` and `fill`, because the recording browser is separate from Orca's tab:
   - `orca-gif-proof act goto <url>`
   - `orca-gif-proof act click "<selector>"` and `act hover "<selector>"`
   - `orca-gif-proof act fill "<selector>" "<text>"`, `act type "<text>"`, `act press Enter`
   - `orca-gif-proof act scroll <pixels|top|bottom|"<selector>">`
   - `orca-gif-proof act wait <ms>`, to let an animation or a request finish on camera

   Selectors are CSS. An element off screen is scrolled into view first. Each `act` returns once the result has painted.
3. **Hold key states.** After an action whose result is part of the claim, run `orca-gif-proof snap --label "Signed in: dashboard loaded"`. Write the label as a short past-tense step. The GIF holds that picture for 1.6 s with its caption.
   Done when you have one snap for the starting state, one per result that matters, and one for the final state.
4. **Finish.** Run `orca-gif-proof finish`. Done when it prints the GIF path, its length, size, and a Markdown embed line. The motion around each action plays in real time, the waits between your commands are cut, and the GIF plays at 20 fps, 960 px wide. Aim for 15 to 30 s; a proof of that length is usually 2 to 5 MB. Exit code 3 means ffmpeg is missing: relay the install hint it prints to the user and let them install it.
5. **Attach.** Put the GIF path and the embed line in your summary. The path is local to this worktree, so say that GitHub renders the image only once the GIF is committed or uploaded. For a pull request, `finish --out docs/proofs/<name>.gif` also copies the GIF to that tracked path and points the embed at it.

Smooth mode needs Google Chrome or Chromium. `orca-gif-proof doctor` says which one it uses; `ORCA_GIF_PROOF_CHROME=/path/to/chrome` picks another. When none is found, `start` says so: use stills mode (below).

## Annotate a step

Always redact real personal or bank data, including names, emails and account details. Set redactions on `start`, so every frame is covered from the first. A start redaction with a selector hides the element in the page itself (its pixels are never captured) and draws a mosaic over it that follows it as the page moves. Cover every place the data appears, including duplicated fields and toasts. Keep labels and overlay text free of private values.

```sh
orca-gif-proof start --url http://localhost:3000 --annotations '{"kind":"redact","selector":"#account-details"}'
orca-gif-proof snap --label "1. Reviewed total" --annotations '[{"kind":"outline","selector":"#total"},{"kind":"badge","selector":"#total","step":1}]'
orca-gif-proof snap --annotations '{"kind":"highlight","selector":"#total"}'
orca-gif-proof snap --annotations '{"kind":"highlight","selector":"#review","style":"spotlight"}'
orca-gif-proof snap --annotations '{"kind":"text","position":"top-right","text":"已保存 · Saved"}'
orca-gif-proof finish
```

- **Highlight** a word or field with a translucent yellow marker. Set `color` to a hex value such as `"#8ce8af"` for another ink. To draw a stroke over successive snaps, increase `progress` from 0 to 1 (full by default). Use `"style":"spotlight"` to dim the surroundings.
- **Outline** the exact bounds of a change. **Badge** its element with the same step number as the caption.
- **Text** explains a result inside the frame. Use a short line, choose any of the four corners, and optionally anchor it to a selector or box. Install a Noto Sans CJK font for Chinese, Japanese or Korean text.
- **Redact** covers content with an opaque mosaic. Inspect the GIF before sharing a proof containing sensitive data.

On `snap`, annotations mark that held still; the element must be visible, so `act scroll` to it first. On `start`, they stay on every frame and follow their elements. For a fixed area, replace `"selector":"#total"` with `"box":{"x":24,"y":80,"width":200,"height":46}`: pixels from the top left of the 1280x800 viewport.

## Example

A fix to the sign-in redirect:

```sh
orca-gif-proof start --url http://localhost:3000/sign-in
orca-gif-proof snap --label "Signed out"
orca-gif-proof act fill "#email" "demo@example.com"
orca-gif-proof act fill "#password" "demo-password"
orca-gif-proof act click "button[type=submit]"
orca-gif-proof act wait 800
orca-gif-proof snap --label "Signed in: dashboard loaded"
orca-gif-proof finish
```

## Stills mode (`start --steps`)

Use it only when the proof must show Orca's own browser tab, Orca's window or a terminal, or when no Chrome is installed. It captures a still whenever the picture changes, so it plays like a slideshow.

- `orca-gif-proof start --steps`, then drive the tab with `orca goto`, `orca click` and `orca fill`, and `snap --label` at key moments; `finish` as above.
- `--source window` records the Orca window. `--manual` records only on `snap`. `snap --file <image>` adds an image you made another way.
- `--video` also records the Orca window as real video, GNOME on Wayland only, with the tab visible on screen.
- Annotations work the same; set redactions on `start`.

`orca-gif-proof --help` lists every command and option; each takes `--json`.
