---
name: gif-proof
description: Record a captioned GIF to demonstrate a UI change, browser workflow or Orca interaction. Use when a reviewer needs to see motion or verify a visible result.
---
<!-- cli-path -->From the plugin checkout, use `node bin/orca-gif-proof`. Examples below shorten this to `orca-gif-proof`.

# Record a GIF proof

Work from the project that should own the GIF. Choose one interaction and the result the viewer needs to see. Use public or synthetic data for shareable examples.

## Smooth browser walkthrough

1. Run `orca-gif-proof doctor`. Smooth capture needs Chrome or Chromium and FFmpeg 7.0+. If a browser lives outside the usual install locations, set `ORCA_GIF_PROOF_CHROME` to its executable.
2. Run `orca-gif-proof start --url <page>`. Wait for the session ID. If this worktree already has an active session, use `status` to identify it. Use `--force` only when authorized to discard that session.
3. Drive the separate recording browser with `act`. Use CSS selectors for targets. Capture a labelled `snap` when the result is visible. Smooth playback holds each snap for 1.6 seconds.
4. Run `finish --out docs/proofs/<name>.gif`. Watch the GIF, check that its captions match the interaction and inspect any masks throughout playback. Include the export path and the printed Markdown in your report. GitHub needs the GIF committed or uploaded for the embed to work.

For a page with a disclosure control:

```sh
orca-gif-proof act click summary
orca-gif-proof snap --label "Opened the field note"
orca-gif-proof finish --out docs/proofs/field-note.gif
```

Other actions are `act goto <url>`, `act hover <selector>`, `act fill <selector> <text>`, `act type <text>`, `act press Enter`, `act scroll <pixels|top|bottom|selector>` and `act wait <ms>`.

## Annotate a step

Pass one JSON object or an array to `--annotations`. Put persistent overlays on `start` and single-step overlays on `snap`. Scroll a target into view before snapping. A selector follows the element. A box uses source pixels from the top left of the viewport, 1280 × 800 in smooth mode.

| Kind | Example object |
| --- | --- |
| Translucent marker | `{"kind":"highlight","selector":"h1","color":"#8ce8af"}` |
| Spotlight | `{"kind":"highlight","selector":"h1","style":"spotlight"}` |
| Rectangle | `{"kind":"outline","selector":"summary"}` |
| Numbered step | `{"kind":"badge","selector":"summary","step":1}` |
| Text | `{"kind":"text","position":"top-right","text":"Opened"}` |
| Mosaic mask | `{"kind":"redact","selector":"#account-details"}` |

For sensitive content, mask every occurrence at `start`, including duplicates or toasts. Keep sensitive values out of commands, captions and overlay text. An opaque fixed-area mask can use `"box":{"x":24,"y":80,"width":200,"height":46}` in place of a selector.

```sh
orca-gif-proof snap --label "Opened the summary" --annotations '[{"kind":"outline","selector":"summary"},{"kind":"badge","selector":"summary","step":1}]'
```

## Orca tab, window or supplied image

Use `start --steps --source browser` to keep changed stills from the Orca tab. Drive that tab with the Orca IDE CLI. Use its configured executable (`ORCA_CLI_COMMAND`), or `orca-ide` on Linux outside an Orca terminal. Use `--source window` when the whole Orca window belongs in the recording.

Use `start --steps --manual` and `snap --file <image>` for explicit frames. To show a desktop animation on GNOME Wayland, `start --steps --video` also captures video while the tab is visible and the desktop unlocked. Video sessions do not support annotations. Run `orca-gif-proof --help` for capture and export options.
