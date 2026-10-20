# For AI agents

This repository is **Open ChatGPT**: a local MCP server / CLI / OpenAI-compatible API that uses a person's own
signed-in chatgpt.com account.

Read **[skills/open-chatgpt/SKILL.md](skills/open-chatgpt/SKILL.md)** first — setup steps, every MCP tool and
CLI command, recipes, plan limits and troubleshooting. Never handle the user's ChatGPT password: the user signs
in themselves in the Chrome window that `open-chatgpt login` opens.

Deeper docs: [docs/plans-and-limits.md](docs/plans-and-limits.md), [docs/how-it-works.md](docs/how-it-works.md).
Code map: `bin/cli.js` (CLI), `src/chatgpt.js` (page driver, selectors in `SEL`), `src/server.js` (REST/OpenAI/MCP),
`src/tools.js` (MCP tools).
