# paseo-personal-bot

Alma-inspired single persistent **Personal Bot** commander for [Paseo](https://paseo.sh) (`>=0.19.3`). Install on **one** primary host to orchestrate workspaces and worker agent lifecycles across **all** connected Paseo hosts (local + remote).

## Features

- **Single Bot, Multi-Host Orchestration**: Automatically bridges all Paseo hosts connected in your Paseo Desktop/Mobile app (and any daemon-peered hosts via `paseo host add`). No need to install on every machine.
- **Control Hub (`对话 / 今日 / 例行任务`)**: Host filter pills, live cross-host KPIs, one-click open/archive across hosts, and routine sweep prompts.
- **6 Multi-Host Lifecycle Tools**:
  - `personal_bot_overview` — inspect all hosts, projects, workspaces, and active workers
  - `personal_bot_dispatch` — open/create a workspace and dispatch a worker on any host (auto-matches host by project when `host` is omitted)
  - `personal_bot_inspect_worker` — read any worker's status, pending permissions, and latest messages
  - `personal_bot_message_worker` — send follow-up steering instructions to any worker
  - `personal_bot_archive_agent` — archive finished agent sessions
  - `personal_bot_archive_workspace` — archive finished or stale workspaces
- **Inline Status Cards & Notifications**: Displays `host · workspace | status` cards in Personal Bot's timeline and sends notifications on worker completion or permission waits.

## Install

Install on your primary Paseo host only:

```bash
paseo plugin add git:xiangsam/paseo-plugins:plugins/paseo-personal-bot
```

> In Paseo Desktop UI (**Settings → Plugins → Add Plugin**), paste:
> `git:xiangsam/paseo-plugins:plugins/paseo-personal-bot`

## Update

```bash
paseo plugin update paseo-personal-bot
```
