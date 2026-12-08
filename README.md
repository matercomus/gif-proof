# orca-agent-gif-proof

> **Work in progress.** This is an early build, changing daily. Commands, file layout and the
> panel can change without notice, and parts listed under "In progress" do not work yet. It is
> not published to any plugin registry. Use it to try the idea, not to depend on it.

An Orca plugin that lets coding agents record a short GIF of their
work, so you can watch what they did instead of re-running it. The agent runs `start --url`,
drives the page with `act`, and runs `finish`; a headless Chrome is streamed at up to 30
frames a second in between, so the GIF shows the cursor gliding, clicks, typing and scrolling. The
**GIF Proofs** panel in Orca's sidebar shows the results for the focused worktree.

## Status

| Part | State |
|---|---|
| CLI: `start`, `act`, `snap`, `finish`, `status`, `list`, `remove`, `cancel`, `doctor` | Works, tested |
| Smooth recording (the default): headless Chrome screencast, eased cursor, click ripples, smooth scroll, 20 fps GIF | Works, tested |
| Stills mode `start --steps`: a frame is kept when Orca's tab or window changes | Works, tested |
| Video feel: real timing, a drawn cursor that glides, click rings, captions | Works, tested |
| GIF Proofs panel: gallery, Record, Add frame, Stop & export, Copy Markdown, Open, Delete | Works, tested |
| Agent skill `skills/gif-proof` and its installer | Works |
| `start --video`: real 30 fps screen recording for motion | Early: GNOME on Wayland only, see below |
| Windows and macOS | Untested; built and run on Linux only |

A smooth recording made by the plugin itself, of a sign-in and a plan pick on a test page
(26 s, 20 fps, 2.1 MB):

![GIF proof: smooth sign-in and plan pick on a test page](docs/proofs/gif-smooth-sample.gif)

## Requirements

- Orca 1.4.248 or newer
- `ffmpeg` on `PATH`, with the `drawtext`, `palettegen` and `paletteuse` filters
- Node 22.18 or newer for the CLI
- Google Chrome or Chromium for smooth recording (`ORCA_GIF_PROOF_CHROME` picks a binary);
  without it, use `start --steps`
- For `start --video` only: GNOME on Wayland, with `gjs` and GStreamer's `pipewiresrc` and
  `openh264enc`

## Try it

```sh
git clone https://github.com/matercomus/orca-agent-gif-proof
cd orca-agent-gif-proof
orca plugin dev load .
```

Orca asks you to approve the plugin first. It runs as a trusted worker (a Node process with
your user's access) and asks for `workspace:read`, `workspace:write` and `agent:read`.

Then, in any worktree open in Orca:

```sh
bin/orca-gif-proof doctor     # checks ffmpeg, Chrome and Orca
bin/orca-gif-proof start --url http://localhost:3000/sign-in   # opens and records the page
bin/orca-gif-proof act fill "#email" "demo@example.com"
bin/orca-gif-proof act click "button[type=submit]"
bin/orca-gif-proof snap --label "Signed in: dashboard loaded"   # holds this state 1.6 s
bin/orca-gif-proof finish     # prints the GIF path and a Markdown embed line
```

Proofs are stored in `.orca/gif-proofs/` inside the worktree and are ignored by git.
`finish --out docs/proofs/<name>.gif` also copies the GIF to a path you can commit, which is
what a pull request needs: GitHub only shows an image that is committed or uploaded.

`start --steps` keeps the earlier stills recorder, for proofs of Orca's own tab, its window
or a terminal: drive the tab with `orca goto` / `click` / `fill` between `start` and `finish`.

## Annotated proofs

Use `--annotations` on `snap` to mark a step or on `start` to mark every capture. A selector tracks an element as the layout changes. A box targets original screenshot pixels (the 1280x800 viewport in smooth mode). In smooth mode a start redaction with a selector hides the element in the page itself, so its pixels are never captured.

```sh
bin/orca-gif-proof start --annotations '{"kind":"redact","selector":"#account-details"}'
bin/orca-gif-proof snap --annotations '{"kind":"highlight","selector":"#total"}'
bin/orca-gif-proof finish
```

The [GIF proof skill](skills/gif-proof/SKILL.md#annotate-a-step) covers marker and spotlight highlights, outlines, badges, text and redaction.

![Marker, spotlight, outline, numbered steps and captions](docs/proofs/gif-annotations-guide.gif)

![Redaction throughout a recording](docs/proofs/gif-annotations-redaction.gif)

## Video proofs

`start --steps --video` also records the Orca window as real video, for claims about motion (an
animation, a transition, a hover effect). `finish` then makes an MP4 beside the GIF, and the
panel plays it. Limits today:

- GNOME on Wayland only. `doctor` says whether it is available on your machine.
- It records what is on screen, so the tab must be visible and the screen unlocked. When it
  cannot record, `start` says why and the proof is built from still frames.

## The agent skill

Orca has no way for a plugin to add a skill to agents yet, so an installer copies it:

```sh
bin/orca-gif-proof install-skill --scope worktree   # this worktree only
bin/orca-gif-proof install-skill --scope user       # every project, in your home folder
```

It writes `gif-proof/SKILL.md` under `.claude/skills/` and `.agents/skills/`.

## Tests

```sh
orca plugin test .
orca plugin check .
```

## How it was designed

`docs/map/` holds the decisions and why they were taken, including where Orca's real plugin
API differs from the original plan (`docs/map/GAPS.md`).

## License

[MIT](LICENSE)
