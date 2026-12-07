# paseo-claude-model-sync

Automatically watches `~/.claude/settings.json` (`modelPicker.options`, `replaceBuiltInOptions`, `model`, `modelSettings`, and `env.CLAUDE_CODE_MODEL_CAPABILITIES`) and live-syncs Claude models & effort levels into [Paseo](https://paseo.sh) (`>=0.19.3`) — with zero manual `config.json` edits and zero daemon restarts.

## Features

- **Live Directory Watcher**: Watches `~/.claude` (or `$CLAUDE_CONFIG_DIR`) so atomic rename writes from tools like `magpie` trigger immediate hot sync via Paseo's `config.patch` + `providers.refresh` APIs.
- **Full Capability Mapping**: Translates `CLAUDE_CODE_MODEL_CAPABILITIES` (`effort`, `xhigh_effort`, `max_effort`) and `modelSettings.<id>.effortLevel` into Paseo `thinkingOptions`, including shorthand alias resolution (`opus`, `sonnet`, `haiku`).
- **Safe Multi-Host Default**: Hosts without `modelPicker.options` are skipped cleanly without modifying Paseo config.

## Install

Install on the Paseo host whose `~/.claude/settings.json` defines `modelPicker.options`:

```bash
paseo plugin add git:xiangsam/paseo-plugins:plugins/paseo-claude-model-sync
```

> In Paseo Desktop UI (**Settings → Plugins → Add Plugin**), paste:
> `git:xiangsam/paseo-plugins:plugins/paseo-claude-model-sync`

## Update

```bash
paseo plugin update paseo-claude-model-sync
```
