# paseo-plugins

Personal collection of [Paseo](https://paseo.sh) plugins (`>=0.19.3`).

## Plugins

| Plugin | Path | Description | Install |
| --- | --- | --- | --- |
| **Obsidian Prism** | [`plugins/paseo-obsidian-prism`](./plugins/paseo-obsidian-prism) | 4 WCAG-verified Obsidian Prism themes, Desktop/Web visual polish, single-line streaming thinking block, and integrated toggleable 1-click **Chat ↔ TUI** in-place tab handoff (default on). Inspired by [`RMvdesi/obsidian-prism`](https://github.com/RMvdesi/obsidian-prism) (`GPL-3.0-only`). | `paseo plugin add git:xiangsam/paseo-plugins:plugins/paseo-obsidian-prism` |
| **Personal Bot** | [`plugins/paseo-personal-bot`](./plugins/paseo-personal-bot) | Alma-inspired persistent Personal Bot commander with a top-sidebar Control Hub (`对话 / 今日 / 例行任务`), worker dispatch tools, inline status cards, and lifecycle notifications. | `paseo plugin add git:xiangsam/paseo-plugins:plugins/paseo-personal-bot` |
| **Claude Model Sync** | [`plugins/paseo-claude-model-sync`](./plugins/paseo-claude-model-sync) | Automatically watches `~/.claude/settings.json` (`modelPicker.options` & `env.CLAUDE_CODE_MODEL_CAPABILITIES`) and live-syncs custom/gateway Claude models & effort levels into Paseo without manual config edits or restarts. | `paseo plugin add git:xiangsam/paseo-plugins:plugins/paseo-claude-model-sync` |

## Quick Install (Any Local or Remote Paseo Host)

```bash
# Theme + visual polish + integrated toggleable TUI Handoff
paseo plugin add git:xiangsam/paseo-plugins:plugins/paseo-obsidian-prism

# Personal Bot commander
paseo plugin add git:xiangsam/paseo-plugins:plugins/paseo-personal-bot

# Live ~/.claude/settings.json modelPicker sync
paseo plugin add git:xiangsam/paseo-plugins:plugins/paseo-claude-model-sync
```

## Updating

```bash
paseo plugin update paseo-obsidian-prism
paseo plugin update paseo-personal-bot
paseo plugin update paseo-claude-model-sync
```
