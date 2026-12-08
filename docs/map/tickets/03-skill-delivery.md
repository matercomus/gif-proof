# Agent skill installation

The plugin ships [the skill](../../../skills/gif-proof/SKILL.md) with its source. Orca reserves the manifest’s `contributes.skills` array. Installing the plugin and installing instructions for an agent are separate actions.

The CLI’s `install-skill` command copies the skill into `.claude/skills/gif-proof/` and `.agents/skills/gif-proof/`. The `worktree` scope uses the project root and the `user` scope uses the home directory. Each installed copy points to the CLI in the checkout used to install it. Rerun the installer after moving that checkout.
