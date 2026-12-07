# paseo-tui-handoff

One-click handoff between Paseo agent chat sessions and native interactive CLI TUIs (**Paseo Terminal**, **Rex**, or **Herdr**), with one-click session reload back into Paseo Chat.

## Features

- **Workspace Header `TUI` Button**: Automatically appears on every active workspace, auto-detects the currently focused agent tab, and lists every active agent in the workspace.
- **Native Resume Resolution**: Reads Paseo's persisted session handle for `pi`, `omp`, `codex`, `claude`, and `opencode`.
- **Multi-Target Launch**:
  - **Paseo Built-in Terminal** (works across local Mac, remote Linux hosts, and mobile)
  - **Rex.app** (macOS AppleScript `run command ... at ...`)
  - **Herdr** (`herdr tab create` + `herdr pane run`)
- **Safe Handback**: Detaches the live Paseo harness process before opening TUI to avoid concurrent writes, and provides a 1-click **Sync back** (`agent.reload()`) when you return to Paseo Chat.
- **Slash Command & Command Center**: `/tui`, `/tui rex`, `/tui herdr`, `/tui sync`.

## Install

```bash
paseo plugin add /Users/huangxiang/workspace/paseo-tui-handoff
```
