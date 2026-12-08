# Listing Agent GIF Proof in Orca

Orca discovers community plugins from public GitHub repositories with the **`orca-plugin` topic** and **a version tag matching the manifest**. This repository has the topic, an MIT license, and a format-2 manifest with the source URL, homepage, description and 256 × 256 PNG icon. Orca’s validator and public listing checks determine eligibility. [Official listing instructions](https://orca.dev/plugins/add) · [Listing policy](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-listing-policy.md)

## Install from a checkout or Git

From an Orca IDE terminal, use `orca plugin dev load .` for a local development folder or `orca plugin install matercomus/orca-agent-gif-proof` for a Git installation. Review the trusted-worker grant before using the approval command Orca prints. The local identity is `local.agent-gif-proof`. Git and catalog installs use `matercomus.agent-gif-proof`. [CLI plugin guide](https://github.com/stablyai/orca/blob/main/skill-guides/orca-cli/references/plugins.md)

The recording skill is a separate, opt-in installation. Invoke the clone’s CLI from your target worktree with `install-skill --scope worktree`. It copies the skill into the project’s agent skill folders. Orca reserves the manifest’s `contributes.skills` array and currently requires it to be empty. [Manifest reference](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-manifest.md)

## Release checklist for maintainers

1. Merge the reviewed release when ready. From that commit, run `orca plugin test .`, `orca plugin validate .` and `orca plugin check .`. Review the license, repository contents and [listing rules](https://orca.dev/plugins/add).
2. Confirm the repository has the `orca-plugin` topic. Tag the exact release commit with the manifest version (for example `v0.1.0` for `0.1.0`) and push the tag. A later update needs a new version and tag.
3. Check the [directory status](https://orca.dev/plugins/matercomus/orca-agent-gif-proof) after discovery runs, usually within about an hour. Address any reported exclusions. Once listed, test `orca plugin install matercomus.agent-gif-proof --catalog community` from a clean Orca profile.

This is the automatic **Community · unreviewed** route. The official catalog directs third-party authors to it. `orca plugin release-entry` prints release metadata for a catalog maintainer. The public listing has no separate submission form. [Catalog contribution guide](https://github.com/stablyai/orca-plugins/blob/main/CONTRIBUTING.md) · [Catalog reference](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-catalog.md)

The add-plugin page still mentions specifying `publisher`. The current manifest reference derives it from the GitHub repository owner and permits omission from Orca 1.4.246. This plugin requires 1.4.248 or later and uses the derived publisher. The manifest passed `validate` and `check` with Orca 1.4.293. [Manifest reference](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-manifest.md)
