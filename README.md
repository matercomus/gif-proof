# orca-agent-gif-proof

> **Work in progress.** This is an early build, changing daily. Commands, file layout and the
> panel can change without notice, and parts listed under "In progress" do not work yet. It is
> not published to any plugin registry. Use it to try the idea, not to depend on it.

An [Orca](https://www.orca.so) plugin that lets coding agents record a short GIF of their
work, so you can watch what they did instead of re-running it. The agent runs two commands,
`start` and `finish`; a background recorder captures the browser tab in between. The
**GIF Proofs** panel in Orca's sidebar shows the results for the focused worktree.

## Status

| Part | State |
|---|---|
| CLI: `start`, `snap`, `finish`, `status`, `list`, `remove`, `cancel`, `doctor` | Works, tested |
| Background recorder (a frame is kept when the picture changes) | Works, tested |
| GIF Proofs panel: gallery, Record, Stop & export, Copy Markdown, Open, Delete | Works, UX fixes in progress |
| Agent skill `skills/gif-proof` and its installer | Works |
| Video feel: about 4 frames a second, real timing, drawn cursor and click rings | In progress |
| Windows and macOS | Untested; built and run on Linux only |

## Requirements

- Orca 1.4.248 or newer
- `ffmpeg` on `PATH`, with the `drawtext`, `palettegen` and `paletteuse` filters
- Node 22.18 or newer for the CLI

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
bin/orca-gif-proof doctor     # checks ffmpeg and Orca
bin/orca-gif-proof start      # the recorder starts in the background
# ... drive the page with orca goto / click / fill ...
bin/orca-gif-proof snap --label "Signed in: dashboard loaded"   # optional
bin/orca-gif-proof finish     # prints the GIF path and a Markdown embed line
```

Proofs are stored in `.orca/gif-proofs/` inside the worktree and are ignored by git.
`finish --out docs/proofs/<name>.gif` also copies the GIF to a path you can commit, which is
what a pull request needs: GitHub only shows an image that is committed or uploaded.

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
