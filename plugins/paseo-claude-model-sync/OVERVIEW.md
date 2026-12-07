# Claude Model Sync

Automatically watches `~/.claude/settings.json` on the host and live-syncs `modelPicker.options` and `env.CLAUDE_CODE_MODEL_CAPABILITIES` into Paseo's built-in `claude` provider — with zero manual `config.json` editing and zero daemon restarts.

## Highlights

- **Live file watcher**: Watches the parent directory of `~/.claude/settings.json` (safe across atomic rename writes from tools like `magpie`).
- **Capability mapping**: Translates `CLAUDE_CODE_MODEL_CAPABILITIES` (`effort`, `xhigh_effort`, `max_effort`) and `modelSettings.<id>.effortLevel` into Paseo `thinkingOptions`.
- **Safe by default**: Hosts without `modelPicker.options` are skipped cleanly without modifying Paseo's config.
