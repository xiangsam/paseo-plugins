# paseo-translate

Format-preserving Markdown translation plugin for [Paseo](https://paseo.sh) (`>=0.19.1`).

Adds a clean **Translate** control to completed thinking (`reasoning`) blocks and assistant reply (`assistant_message`) blocks across Desktop, iOS, and Android using Paseo's official `addTimelineTransformer` + `addTimelineRenderer` + `<Markdown>` APIs.

## Features

- **Thinking & Reply Support**: Independent toggles for completed thinking blocks and completed assistant replies.
- **100% Format Preservation**: Keeps Markdown headings, nested lists, blockquotes, tables, fenced code blocks, inline code, URLs, file paths, and LaTeX intact.
- **In-Place Switch + Bilingual Compare**: Toggle between `译文` (Translated), `对照` (Bilingual), and `原文` (Original), plus one-click copy and re-translate.
- **LLM API + Keyless Fallback**:
  - OpenAI-compatible (`/v1/chat/completions`) & Anthropic-compatible (`/v1/messages`) endpoints (works with OpenAI, Anthropic, DeepSeek, Ollama, CLIProxyAPI, etc.).
  - Built-in keyless free fallback (Google Translate wrapped in a Markdown/code placeholder shield) so it works immediately with zero API key setup.
- **Persistent Cache**: Cached translations stored locally at `~/.paseo/paseo-translate/cache.json` (mode `0600`).
