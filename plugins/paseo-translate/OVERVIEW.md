# Paseo Translate

Adds unobtrusive, format-preserving **Translate** buttons to completed **thinking (reasoning)** blocks and **assistant reply** blocks across Desktop, iOS, and Android.

## Highlights

- **Streaming-safe**: Only activates after a thinking or reply block finishes (`phase === "complete"`), leaving live streaming completely untouched.
- **Format-preserving**: Preserves Markdown headings, lists, blockquotes, tables, inline code, fenced code blocks, links, and LaTeX math.
- **In-place + Bilingual Toggle**: Switch cleanly between **Translated**, **Bilingual**, and **Original**, with one-click copy and persistent local disk caching (`~/.paseo/paseo-translate/cache.json`).
- **Dual Engine**: Configure any OpenAI-compatible or Anthropic-compatible LLM API (OpenAI, DeepSeek, Claude, Ollama, CLIProxyAPI) for maximum technical precision, with automatic keyless free translation fallback out of the box.
