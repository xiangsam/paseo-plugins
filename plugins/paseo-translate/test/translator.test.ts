import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_TRANSLATE_SETTINGS, type TranslateSettings } from "../shared/contracts";
import { TranslationCacheStore } from "../server/cache-store";
import {
  resolveActiveEngine,
  translateMarkdownBlock,
  type FetchLike,
} from "../server/translator";

async function makeTempCache(): Promise<{ dir: string; cache: TranslationCacheStore }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-translate-test-"));
  const cache = new TranslationCacheStore({
    filePath: path.join(dir, "cache.json"),
    maxEntries: 10,
  });
  return { dir, cache };
}

describe("Translator engines & persistent cache", () => {
  it("auto-selects keyless free fallback when LLM fields are empty and detects OpenAI vs Anthropic when configured", () => {
    assert.equal(resolveActiveEngine(DEFAULT_TRANSLATE_SETTINGS).kind, "free");

    assert.equal(
      resolveActiveEngine({
        ...DEFAULT_TRANSLATE_SETTINGS,
        apiBaseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
      }).kind,
      "openai",
    );

    assert.equal(
      resolveActiveEngine({
        ...DEFAULT_TRANSLATE_SETTINGS,
        apiBaseUrl: "https://api.anthropic.com",
        model: "claude-3-5-haiku-latest",
      }).kind,
      "anthropic",
    );

    assert.equal(
      resolveActiveEngine({
        ...DEFAULT_TRANSLATE_SETTINGS,
        apiBaseUrl: "http://127.0.0.1:8317/v1",
        model: "claude-sonnet-4-5",
      }).kind,
      "openai",
    );
  });

  it("translates via OpenAI-compatible API, caches persistently on disk, and honors forceRefresh", async () => {
    const { dir, cache } = await makeTempCache();
    let calls = 0;

    const fakeFetch: FetchLike = async (url, init) => {
      calls++;
      assert.equal(String(url), "https://gateway.local/v1/chat/completions");
      const headers = init?.headers as Record<string, string>;
      assert.equal(headers.Authorization, "Bearer test-dummy-value");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "已完成 `cache.ts` 重构。\n\n```ts\nconst ok = true;\n```",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const settings: TranslateSettings = {
      ...DEFAULT_TRANSLATE_SETTINGS,
      engine: "auto",
      apiBaseUrl: "https://gateway.local/v1",
      apiKey: "test-dummy-value",
      model: "gpt-4o-mini",
      targetLang: "zh-CN",
    };

    try {
      const sample = "Refactored `cache.ts`.\n\n```ts\nconst ok = true;\n```";
      const first = await translateMarkdownBlock({
        text: sample,
        sourceType: "reasoning",
        settings,
        cache,
        fetchImpl: fakeFetch,
      });
      assert.equal(first.ok, true);
      assert.equal(first.engineUsed, "openai");
      assert.equal(first.cached, false);
      assert.match(first.translatedText ?? "", /已完成 `cache.ts` 重构/);
      assert.equal(calls, 1);

      // Re-open cache from disk -> must hit disk cache with 0 network calls
      const reloadedCache = new TranslationCacheStore({
        filePath: path.join(dir, "cache.json"),
      });
      const second = await translateMarkdownBlock({
        text: sample,
        sourceType: "reasoning",
        settings,
        cache: reloadedCache,
        fetchImpl: fakeFetch,
      });
      assert.equal(second.ok, true);
      assert.equal(second.cached, true);
      assert.equal(calls, 1);

      // forceRefresh bypasses cache
      const third = await translateMarkdownBlock({
        text: sample,
        sourceType: "reasoning",
        forceRefresh: true,
        settings,
        cache: reloadedCache,
        fetchImpl: fakeFetch,
      });
      assert.equal(third.ok, true);
      assert.equal(third.cached, false);
      assert.equal(calls, 2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("shares one upstream call between identical concurrent translations, but not with forceRefresh", async () => {
    const { dir, cache } = await makeTempCache();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowFetch: FetchLike = async () => {
      calls++;
      await gate;
      return new Response(JSON.stringify({ choices: [{ message: { content: "译文" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const settings: TranslateSettings = {
      ...DEFAULT_TRANSLATE_SETTINGS,
      engine: "openai",
      apiBaseUrl: "https://gateway.local/v1",
      model: "gpt-4o-mini",
    };
    const req = (forceRefresh = false) =>
      translateMarkdownBlock({
        text: "Same block",
        sourceType: "assistant_message",
        forceRefresh,
        settings,
        cache,
        fetchImpl: slowFetch,
      });

    try {
      const a = req();
      const b = req();
      // Let a/b miss the cache and register (a) / join (b) before the forced request starts
      await new Promise((resolve) => setTimeout(resolve, 20));
      const forced = req(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      const [ra, rb, rf] = await Promise.all([a, b, forced]);
      assert.equal(ra.translatedText, "译文");
      assert.equal(rb.translatedText, "译文");
      assert.equal(rf.translatedText, "译文");
      assert.equal(calls, 2, "identical non-forced requests dedupe; forceRefresh runs its own call");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("translates via Anthropic Messages API and keyless free engine preserving code fences", async () => {
    const { dir, cache } = await makeTempCache();

    const anthropicFetch: FetchLike = async (url, init) => {
      assert.equal(String(url), "https://api.anthropic.com/v1/messages");
      const headers = init?.headers as Record<string, string>;
      assert.equal(headers["anthropic-version"], "2023-06-01");
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "### 结论\n\n保留 `foo()` 不变。" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const googleFetch: FetchLike = async (url) => {
      const parsed = new URL(String(url));
      const q = parsed.searchParams.get("q") ?? "";
      const translated = q
        .split("\n")
        .map((line) => (line.includes("@@PSEP99@@") || !line.trim() ? line : `译：${line}`))
        .join("\n");
      return new Response(JSON.stringify([[[translated, q]]]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    try {
      const anthropicRes = await translateMarkdownBlock({
        text: "### Conclusion\n\nKeep `foo()` intact.",
        sourceType: "assistant_message",
        settings: {
          ...DEFAULT_TRANSLATE_SETTINGS,
          engine: "anthropic",
          apiBaseUrl: "https://api.anthropic.com",
          apiKey: "dummy-anthropic-val",
          model: "claude-3-5-haiku-latest",
        },
        cache,
        fetchImpl: anthropicFetch,
      });
      assert.equal(anthropicRes.ok, true);
      assert.equal(anthropicRes.engineUsed, "anthropic");
      assert.match(anthropicRes.translatedText ?? "", /### 结论/);

      const freeRes = await translateMarkdownBlock({
        text: "## Plan\n\n- Check `index.ts`\n\n```bash\necho hello\n```",
        sourceType: "reasoning",
        settings: {
          ...DEFAULT_TRANSLATE_SETTINGS,
          engine: "free",
        },
        cache,
        fetchImpl: googleFetch,
      });
      assert.equal(freeRes.ok, true);
      assert.equal(freeRes.engineUsed, "free");
      assert.match(freeRes.translatedText ?? "", /^## 译：Plan/m);
      assert.match(freeRes.translatedText ?? "", /^- 译：Check `index.ts`/m);
      assert.match(freeRes.translatedText ?? "", /echo hello/);
      assert.equal((freeRes.translatedText ?? "").includes("译：echo hello"), false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
