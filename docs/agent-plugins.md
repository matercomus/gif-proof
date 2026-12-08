# Use GIF Proof as an agent plugin

Claude Code and Codex can each load the recording skill and CLI from this repository. Install the [recording dependencies](../README.md#installation-and-support), clone the repo, then choose your agent below. You can also install [just the skill](../README.md#install-for-claude-code-or-codex).

## Claude Code

To try the checkout for one session, open a terminal in the project you want to record and run `claude --plugin-dir /absolute/path/to/gif-proof`. To keep the plugin installed, register the checkout as a marketplace.

```sh
claude plugin marketplace add /absolute/path/to/gif-proof
claude plugin install gif-proof@gif-proof-plugins
claude plugin details gif-proof@gif-proof-plugins
```

Open a new session in your project and enter `/gif-proof:gif-proof` followed by the interaction to record. After the marketplace files reach the default branch, you can use `matercomus/gif-proof` as the marketplace source. [Claude Code marketplaces](https://code.claude.com/docs/en/plugins/marketplace-reference)

## Codex CLI

From the project you want to record, register the checkout and enable the plugin.

```sh
codex plugin marketplace add /absolute/path/to/gif-proof
codex plugin add gif-proof@gif-proof-plugins
codex plugin list --marketplace gif-proof-plugins --json
```

In a new session, open the skill picker with `$`, choose `gif-proof:gif-proof`, and describe the recording. After the marketplace files reach the default branch, you can use `codex plugin marketplace add matercomus/gif-proof` to install the marketplace from Git. [Codex skills](https://developers.openai.com/codex/skills) · [Marketplace commands](https://developers.openai.com/plugins/build/plugins#add-a-marketplace-from-the-cli)

## How the bundled skill locates the CLI

Both plugins include `skills/gif-proof/SKILL.md` and `bin/gif-proof`. The agent resolves the CLI from the location of its loaded skill, then runs Node from the project being recorded. This keeps proofs in the project even when the plugin lives in an agent cache. For a local marketplace, keep the source checkout available. [Claude Code skill paths](https://code.claude.com/docs/en/skills#available-string-substitutions) · [OpenAI skill resources](https://developers.openai.com/plugins/build/skills#add-supporting-resources)

## For maintainers

- Claude Code reads `.claude-plugin/plugin.json`, discovers the top-level `skills/` directory, and uses `.claude-plugin/marketplace.json` for the marketplace. Claude Code supports the bundled `bin/` directory. Its validator warns that claude.ai and Cowork distribution would require a different layout. [Claude Code manifest](https://code.claude.com/docs/en/plugins/manifest-reference)
- Codex reads its supported `.codex-plugin/plugin.json` manifest, which points to `./skills/`. The marketplace lives in `.agents/plugins/marketplace.json` and references the repository root. [OpenAI plugin packaging](https://developers.openai.com/plugins/build/plugins)
- Local marketplace installation and skill discovery were verified on Linux with Claude Code 2.1.339 and Codex CLI 0.174.0. In both cases the bundled CLI passed its version and dependency checks from a separate consumer project.
- For release, align the versions, test installation from the release source, and use the respective publisher workflows if you want to submit to the public directories. [Claude publishing](https://code.claude.com/docs/en/plugins/publish) · [OpenAI submission](https://developers.openai.com/plugins/deploy/submission)
