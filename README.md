# Agent GIF Proof

Record a browser walkthrough as a captioned GIF you can drop into a pull request.

![A browser walkthrough recorded with Agent GIF Proof](docs/examples/hero.gif)

[![CI](https://github.com/matercomus/orca-agent-gif-proof/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/matercomus/orca-agent-gif-proof/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Record your first GIF

Install **Git, Node.js LTS 22.18 or newer, Chrome or Chromium, and FFmpeg 7 or newer**. The CLI runs directly from the clone. The little field guide below is included so you can record a click and its result offline. [Installation by OS](#installation-and-support)

```sh
git clone https://github.com/matercomus/orca-agent-gif-proof.git
cd orca-agent-gif-proof
node bin/orca-gif-proof doctor
node bin/orca-gif-proof start --url "$(node -p "require('node:url').pathToFileURL('docs/try.html').href")"
node bin/orca-gif-proof act click summary
node bin/orca-gif-proof snap --label "Opened the field note"
node bin/orca-gif-proof finish --out ./first-proof.gif
```

Open `first-proof.gif` in your browser. You should see the cursor glide to the question, a click ripple, then the answer held on screen with its caption. To record your own app, replace the file URL with its address and `summary` with a CSS selector. Run the CLI from the project where you want the GIF to live.

## What you can show

- **Motion.** Guide the cursor, click a control, type into a field, or scroll to the next section. The recording keeps the action and trims the idle time between commands.
- **Annotations.** Highlight a phrase, spotlight an element, outline a control with a rectangle, add numbered steps, or place text in a corner. Attach annotations to a single `snap` or to the whole session at `start`.
- **Redaction.** Cover an element with an opaque mosaic. Set masks at `start` to cover the recording from its first frame. Watch the export before sharing, including during scrolling and navigation.
- **Sharing.** Export a looping GIF and copy the Markdown that `finish` prints. Commit the exported file alongside the Markdown or upload it to your PR.
- **Orca integration.** Browse proofs for the focused worktree in the GIF Proofs panel, or install the bundled skill so your coding agent can drive the CLI.

[Watch the examples and see how they were recorded](docs/examples/README.md) · [Annotation syntax and examples](skills/gif-proof/SKILL.md)

## Installation and support

Start with [Git](https://git-scm.com/downloads) and a [current Node.js LTS](https://nodejs.org/en/download). The encoder needs `ffmpeg` and `ffprobe` on your PATH, with `drawtext`, `palettegen` and `paletteuse` for captioned output. The smooth recorder uses its own temporary Chrome profile.

| Platform | Install the recorder dependencies | Support |
| --- | --- | --- |
| Linux | On Debian 13, run `sudo apt install ffmpeg chromium`. On other distributions, check `ffmpeg -version` for 7.0+ and install Chrome or Chromium. [Linux builds](https://ffmpeg.org/download.html#build-linux) | Smooth CLI and Orca still capture tested on Linux. Optional desktop video requires GNOME on Wayland. |
| macOS | Install Chrome in Applications. Run `brew install ffmpeg-full`, then `export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"` in the recording shell. [Homebrew formula](https://formulae.brew.sh/formula/ffmpeg-full) | Smooth CLI and Orca panel unverified. Desktop video has no macOS backend. |
| Windows | Install [Chrome](https://www.google.com/chrome/) and extract a [Windows FFmpeg build](https://ffmpeg.org/download.html#build-windows). Add its `bin` folder to PATH. Use PowerShell and the `node bin/orca-gif-proof` invocation above. | Smooth CLI and Orca panel unverified. Desktop video has no Windows backend. |

Run `node bin/orca-gif-proof doctor` to check tool discovery. Set `ORCA_GIF_PROOF_CHROME` or `ORCA_GIF_PROOF_FFMPEG` to an executable path for a nonstandard installation. Standalone smooth recording works without Orca. For the gallery, Orca tab capture and worktree selectors, use Orca 1.4.248 or newer.

## Use it in Orca

In an **Orca IDE terminal** at the root of the clone, run:

```sh
orca plugin dev load .
```

Review the access Orca lists. If you trust this checkout, rerun the approval command Orca prints. The panel runs as a trusted worker with your user account’s filesystem access. It requests `workspace:read` for the focused project, `workspace:write` to open proof files and `agent:read` to refresh on agent activity. Open **GIF Proofs** in the sidebar.

To give an agent the recording instructions in this worktree, run `node bin/orca-gif-proof install-skill --scope worktree`. For another project, invoke the clone’s CLI from that project. The installed skill points to the CLI in your clone, so reinstall it if you move the clone. [Catalog and Git installation](docs/shop.md)

## How it works

`start --url` opens headless Chrome. Each `act` sends browser input and records the cursor, page and transitions. A labelled `snap` holds a key state for 1.6 seconds. At `finish`, FFmpeg encodes the action and holds into a 20 fps GIF, 960 pixels wide by default. Worktree-local sessions and exports live under `.orca/gif-proofs/`. Use `--out` for a copy at a shareable path.

To record **Orca’s own tab**, use `start --steps --source browser` and drive the tab in Orca. To capture a desktop animation on supported GNOME systems, `start --steps --video` uses the focused window or a screen fallback. With a visible tab and a successful crop, it exports an MP4 alongside the GIF. If video capture is unavailable, the recorder reports why and falls back to stills.

## Roadmap and contributing

The next platform milestones are a verified smooth recording on macOS and Windows, then native desktop video backends. A first contribution can be as small as running the walkthrough on your OS and reporting what happened. Example recordings and fixes for unclear diagnostics are welcome too. [Good first issues and contributor guide](CONTRIBUTING.md#good-first-issues)

[MIT license](LICENSE)
