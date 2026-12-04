# Skill delivery

Type: research (AFK)

## Question

The brief wants a `contributes.skills` entry that injects the skill into every Orca agent
session. `skills` is reserved in Orca 1.4.288. How do agents get the skill?

## Resolution

Ship the skill in the plugin at `skills/gif-proof/SKILL.md` and install it on request:
`orca-gif-proof install-skill --scope worktree|user`.

- `worktree` copies it to `.claude/skills/gif-proof/` and `.agents/skills/gif-proof/` in a
  worktree, where Claude Code, Codex and OpenCode find project skills.
- `user` copies it to `~/.claude/skills/gif-proof/` and `~/.agents/skills/gif-proof/`, so
  every agent on the machine has it.

The installed copy names the CLI by its absolute path, so nothing has to be on `PATH`.

Why not the alternatives:

- An `agent.prompt.before` hook could append the instructions to every prompt Orca submits.
  Rejected for the MVP: it would rewrite prompts of agents in the owner's other workspaces
  the moment the plugin loads, and the owner said not to touch other projects.
- `contributes.mcpServers` (since 1.4.276) could offer the three verbs as MCP tools to every
  agent Orca launches. A good next step, out of scope for the MVP.

During this build only the `worktree` scope is used, on this repo. The `user` install is
left for the owner (one command, see the README).
