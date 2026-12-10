# GIF Proof

A standalone CLI any coding agent can use to record a smooth, captioned GIF proof of its work.

![Following a link on Python.org with a gliding cursor and numbered annotations](docs/examples/hero.gif)

[![CI](https://github.com/matercomus/gif-proof/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/matercomus/gif-proof/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Install for Claude Code or Codex

Install **Git, Node.js LTS 22.18 or newer, Chrome or Chromium, and FFmpeg 7 or newer**. Install from the GitHub checkout. There is no JavaScript dependency installation or build step. [Installation by OS](#installation-and-support)

```sh
git clone https://github.com/matercomus/gif-proof.git
cd gif-proof
node bin/gif-proof install-skill --scope user
```

This installs the recording skill into your personal Claude Code and Codex skill folders. It points back to the CLI in this checkout, so keep the clone in place. To install for just one project, run the clone’s CLI **from that project** with `install-skill --scope worktree`.

- **Claude Code.** In your app’s project, type `/gif-proof` and describe the interaction you want recorded.
- **Codex.** Ask, “Use $gif-proof to record opening the settings panel. Export the walkthrough to docs/proofs/settings.gif.”
- **Cursor, Gemini CLI and other agents.** Give the agent the path to `bin/gif-proof` in your clone. Ask it to run the CLI with Node from your project directory, record the interaction and return the GIF path. The same commands work directly in a terminal.

[Agent plugin installation and development](docs/agent-plugins.md) · [Claude Code skills](https://code.claude.com/docs/en/skills) · [Codex skills](https://developers.openai.com/codex/skills)

## Record your first GIF

From the clone, try this offline walkthrough of the included field guide. A terminal is all you need once the recording dependencies are installed.

```sh
node bin/gif-proof doctor
node bin/gif-proof start --url "$(node -p "require('node:url').pathToFileURL('docs/try.html').href")"
node bin/gif-proof act click summary
node bin/gif-proof snap --label "Opened the field note"
node bin/gif-proof finish --out ./first-proof.gif
```

Open `first-proof.gif` in your browser. You should see the cursor glide to the question, a click ripple, then the answer held on screen with its caption. To record your own app, replace the file URL with its address and `summary` with a CSS selector. Run the CLI from the project where you want the GIF to live.

## What you can show

- **Motion.** Guide the cursor, click a control, type into a field, or scroll to the next section. The recording keeps the action and trims the idle time between commands.
- **Annotations.** Highlight a phrase, spotlight an element, outline a control with a rectangle, add numbered steps, or place text in a corner. Attach annotations to a single `snap` or to the whole session at `start`.
- **Redaction.** Cover an element with an opaque mosaic. Set masks at `start` to cover the recording from its first frame. Watch the export before sharing, including during scrolling and navigation.
- **Sharing.** Export a looping GIF and copy the Markdown that `finish` prints. Commit the exported file alongside the Markdown or upload it to your PR.

[Watch the examples and see how they were recorded](docs/examples/README.md) · [Annotation syntax and examples](skills/gif-proof/SKILL.md)

## Installation and support

Start with [Git](https://git-scm.com/downloads) and a [current Node.js LTS](https://nodejs.org/en/download). The encoder needs `ffmpeg` and `ffprobe` on your PATH, with `drawtext`, `palettegen` and `paletteuse` for captioned output. The smooth recorder uses its own temporary Chrome profile and deletes it when the recording ends. It never uses your browser's profile.

| Platform | Install the recorder dependencies | Support |
| --- | --- | --- |
| Linux | On Debian 13, run `sudo apt install ffmpeg chromium`. On other distributions, check `ffmpeg -version` for 7.0+ and install Chrome or Chromium. [Linux builds](https://ffmpeg.org/download.html#build-linux) | Smooth recording verified on Linux. |
| macOS | Install Chrome in Applications. Run `brew install ffmpeg-full`, then `export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"` in the recording shell. [Homebrew formula](https://formulae.brew.sh/formula/ffmpeg-full) | Native recording unverified. |
| Windows | Install [Chrome](https://www.google.com/chrome/) and extract a [Windows FFmpeg build](https://ffmpeg.org/download.html#build-windows). Add its `bin` folder to PATH. Use PowerShell and the `node bin/gif-proof` invocation above. | Native recording unverified. |

Run `node bin/gif-proof doctor` to check tool discovery. Set `ORCA_GIF_PROOF_CHROME` or `ORCA_GIF_PROOF_FFMPEG` to an executable path for a nonstandard installation. The CLI defaults to the current Git project. Existing users can keep invoking `orca-gif-proof`.

## How it works

`start --url` opens headless Chrome with a temporary profile. Each `act` sends browser input and records the cursor, page and transitions. A labelled `snap` holds a key state for 1.6 seconds. At `finish`, FFmpeg encodes the action and holds into a 20 fps GIF, 960 pixels wide by default.

### Your browser stays signed in

A recording never shares your own browser profile, where a test account's sign-in would sign you out.

- `start --url` uses a fresh temporary profile, deleted when the recorder stops.
- `start --profile <name>` keeps a named profile under `~/.local/state/gif-proof/profiles/`, or under `$GIF_PROOF_STATE_DIR/profiles/` when that variable is set, for sign-ins that must survive. A state folder inside a browser's own profile folder is refused.
- `start --steps --orca-profile new --url <page>` opens the recording's own Orca tab in a fresh isolated Orca profile. gif-proof closes the tab and deletes the profile at `finish` or `cancel`.
- Orca stills refuse to record a tab in Orca's Default profile or in an imported profile. `--allow-default-profile` overrides that refusal and the named-profile check.

To confirm a run left your session alone, note that you are signed in to a site in your browser or Orca's Default profile. Run a recording that signs a test account into the same site. Then reload your tab and check that you are still signed in as yourself.

New projects keep recordings in `.gif-proofs/`. Existing projects can continue using `.orca/gif-proofs/` in place. Pass a path such as `--out ./walkthrough.gif` to create a shareable copy. [Storage selection](docs/map/tickets/06-storage-layout.md)

## Optional Orca panel

The **GIF Proofs** panel browses recordings for the focused worktree. In an Orca IDE terminal (Orca 1.4.248+), install it from Git today:

```sh
orca plugin install matercomus/gif-proof
```

After the first tagged release appears in the community shop, use `orca plugin install matercomus.agent-gif-proof --catalog community`. Review the access Orca lists before using its approval command. The panel runs as a trusted worker and requests workspace read/write and agent read access. Open **GIF Proofs** in the sidebar. [Shop and development installation](docs/shop.md)

Orca also provides `--worktree` selectors and capture of its own tab or window. Use `start --steps --orca-profile new --url <page>` to capture changed stills from a tab in its own isolated profile. On GNOME Wayland, `start --steps --video` uses the focused window or a screen fallback and can export an MP4 alongside the GIF. Ordinary browser walkthroughs use the standalone recorder.

## Roadmap and contributing

- **Agent plugins.** Test the tagged release from Git and prepare public Claude Code and Codex directory listings. Both agents can already load the bundled skill from a local checkout.
- **npm distribution.** Build and test a JavaScript release artifact before publishing `gif-proof`. The current source distribution uses Node’s TypeScript support outside `node_modules`.
- **Platform support.** Verify smooth recording on macOS and Windows, then add native desktop video backends.

A first contribution can be as small as running the walkthrough on your OS and reporting what happened. Example recordings and fixes for unclear diagnostics are welcome too. [Good first issues and contributor guide](CONTRIBUTING.md#good-first-issues)

[MIT license](LICENSE)
