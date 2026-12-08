# Contributing to Agent GIF Proof

A report from a desktop we haven’t tested is a contribution. Try the [quick start](README.md#record-your-first-gif), open the exported GIF, and tell us what played, what looked wrong, and which versions you used. If you want to send a patch, fork the repo, make a branch from `main`, and open a pull request back to `main`.

## Find your way around

| For a change to… | Start in… |
| --- | --- |
| Commands, flags and output | `src/cli.ts` |
| Smooth browser actions and encoding | `src/core/smooth.ts`, `src/core/smooth-page.ts` |
| Annotations and masks | `src/core/annotations.ts`, `src/core/annotation-render.ts` |
| Desktop video capture | `src/core/screencast.ts`, `helpers/` |
| The gallery and its commands | `src/panel/`, `src/worker-app.ts` |
| Instructions agents follow | `skills/gif-proof/SKILL.md` |

## Check a change

With Node, FFmpeg and Chrome installed, run the standalone tests from the clone. There are no JavaScript dependencies to install.

```sh
pnpm test
```

With the Orca IDE CLI installed, run the full suite including host-worker tests, then validate the plugin. Run these commands in an Orca terminal.

```sh
orca plugin test .
orca plugin check .
```

For recording changes, export a GIF and watch it through once. Check captions at their displayed size, inspect masks during motion, and include commands a reviewer can repeat. Use a public page or a synthetic fixture for anything you share.

## Good first issues

- **Test a new OS.** Try the README walkthrough on macOS or Windows and report the versions, browser discovery result, and whether the exported GIF plays.
- **Add a gallery example.** Record a short interaction on a public site. Include the source URL, attribution and steps. Keep the GIF under 5 MB.
- **Improve a diagnostic.** Start with a missing executable or incorrect selector. Include the current message, the recovery step you expected, and a test for the new wording.

For a larger change such as a new video backend, open an issue describing your OS, capture permissions and a small workflow you can demonstrate. The [MIT license](LICENSE) applies to project contributions.
