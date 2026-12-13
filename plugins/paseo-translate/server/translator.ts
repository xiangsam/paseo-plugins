import {
  describeTargetLanguage,
  type TranslateSettings,
  type TranslateSourceType,
} from "../shared/contracts";
import {
  countCodeFenceDelimiters,
  resolveEffectiveTargetLang,
  splitMarkdownIntoSafeChunks,
  translateMarkdownWithProtection,
} from "../shared/markdown-protect";
import {
  computeTranslationCacheKey,
  type TranslationCacheStore,
} from "./cache-store";

export type ResolvedEngineKind = "openai" | "anthropic" | "free";

export interface TranslateExecutionResult {
  ok: boolean;
  translatedText?: string;
  engineUsed?: ResolvedEngineKind;
  modelUsed?: string;
  targetLang: string;
  cached?: boolean;
  durationMs?: number;
  error?: string;
}

export type FetchLike = typeof fetch;

export function resolveActiveEngine(settings: TranslateSettings): {
  kind: ResolvedEngineKind;
  reason: string;
} {
  const hasLlmConfig =
    settings.apiBaseUrl.trim().length > 0 && settings.model.trim().length > 0;

  if (settings.engine === "free") {
    return { kind: "free", reason: "Explicit free engine" };
  }
  if (settings.engine === "openai") {
    return { kind: "openai", reason: "Explicit OpenAI-compatible engine" };
  }
  if (settings.engine === "anthropic") {
    return { kind: "anthropic", reason: "Explicit Anthropic-compatible engine" };
  }

  // engine === "auto"
  if (!hasLlmConfig) {
    return { kind: "free", reason: "No LLM API configured; using keyless free fallback" };
  }

  if (settings.llmProtocol === "anthropic") {
    return { kind: "anthropic", reason: "Auto engine with Anthropic protocol" };
  }
  if (settings.llmProtocol === "openai") {
    return { kind: "openai", reason: "Auto engine with OpenAI protocol" };
  }

  const lowerUrl = settings.apiBaseUrl.trim().toLowerCase();
  const lowerModel = settings.model.trim().toLowerCase();
  if (
    lowerUrl.includes("/chat/completions") ||
    lowerUrl.includes("openai") ||
    lowerUrl.includes("deepseek") ||
    lowerUrl.includes("openrouter")
  ) {
    return { kind: "openai", reason: "Auto-detected OpenAI-compatible endpoint" };
  }
  if (lowerUrl.includes("anthropic") || lowerUrl.endsWith("/v1/messages") || lowerUrl.endsWith("/messages")) {
    return { kind: "anthropic", reason: "Auto-detected Anthropic endpoint" };
  }
  if (lowerModel.startsWith("claude-") && !lowerUrl.includes("/v1")) {
    return { kind: "anthropic", reason: "Auto-detected Claude model on Anthropic base URL" };
  }
  return { kind: "openai", reason: "Default OpenAI-compatible endpoint" };
}

export function computeEngineSignature(
  settings: TranslateSettings,
  engineKind: ResolvedEngineKind,
): string {
  if (engineKind === "free") return "free:google-mt:v1";
  return [
    engineKind,
    settings.model.trim(),
    settings.preserveTechnicalTerms ? "keep-terms" : "translate-terms",
    settings.customPrompt.trim(),
  ].join("|");
}

function buildOpenAiEndpoint(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

function buildAnthropicEndpoint(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/messages")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

export function buildLlmTranslationSystemPrompt(input: {
  sourceType: TranslateSourceType;
  targetLang: string;
  preserveTechnicalTerms: boolean;
  customPrompt?: string;
}): string {
  const { englishName } = describeTargetLanguage(input.targetLang);
  const blockLabel =
    input.sourceType === "reasoning"
      ? "an AI model's internal reasoning/thinking trace"
      : "an AI coding assistant's Markdown reply";

  const rules = [
    `You are an expert technical translator. Translate ${blockLabel} into ${englishName}.`,
    "STRICT FORMATTING RULES (CRITICAL):",
    "1. Preserve 100% of the original Markdown structure verbatim: headings (#..######), bullet/numbered/task lists & indentation levels, blockquotes (>), horizontal rules, bold/italic emphasis, and Markdown tables (keep all pipe separators and column alignment).",
    "2. Keep ALL fenced code blocks (```...``` / ~~~...~~~), inline code spans (`...`), URLs, file paths, CLI flags, environment variables, and LaTeX math ($...$ / $$...$$) 100% UNCHANGED.",
    input.preserveTechnicalTerms
      ? "3. Keep established software engineering / AI technical terms, API identifiers, library names, and symbols in their standard form when natural (e.g. token, cache, API, JSON, DOM, WebSocket, git rebase)."
      : "3. Translate prose naturally into the target language while keeping code identifiers verbatim.",
    "4. Do NOT summarize, omit, add commentary, add prefixes/suffixes, or wrap the output in an extra Markdown code fence.",
    "5. Output ONLY the translated Markdown text.",
  ];

  const extra = input.customPrompt?.trim();
  if (extra) {
    rules.push("", `Additional user instructions: ${extra}`);
  }

  return rules.join("\n");
}

function stripAccidentalOuterFence(original: string, output: string): string {
  const trimmed = output.trim();
  if (original.trim().startsWith("```")) return trimmed;
  const match = /^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAiChunk(
  fetchImpl: FetchLike,
  settings: TranslateSettings,
  systemPrompt: string,
  chunk: string,
): Promise<string> {
  const endpoint = buildOpenAiEndpoint(settings.apiBaseUrl);
  if (!endpoint) {
    throw new Error("OpenAI API Base URL is empty. Configure it in Paseo Translate settings.");
  }
  const model = settings.model.trim();
  if (!model) {
    throw new Error("Model name is empty. Configure it in Paseo Translate settings.");
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (settings.apiKey.trim()) {
    headers.Authorization = `Bearer ${settings.apiKey.trim()}`;
  }

  const resp = await fetchWithTimeout(
    fetchImpl,
    endpoint,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: chunk },
        ],
      }),
    },
    settings.timeoutMs,
  );

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => "");
    throw new Error(`LLM API HTTP ${resp.status}: ${bodyText.slice(0, 260) || resp.statusText}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
  };
  const rawContent = data.choices?.[0]?.message?.content;
  let text = "";
  if (typeof rawContent === "string") {
    text = rawContent;
  } else if (Array.isArray(rawContent)) {
    text = rawContent
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  if (!text.trim()) {
    throw new Error("LLM API returned an empty translation response.");
  }
  return stripAccidentalOuterFence(chunk, text);
}

async function callAnthropicChunk(
  fetchImpl: FetchLike,
  settings: TranslateSettings,
  systemPrompt: string,
  chunk: string,
): Promise<string> {
  const endpoint = buildAnthropicEndpoint(settings.apiBaseUrl);
  if (!endpoint) {
    throw new Error("Anthropic API Base URL is empty. Configure it in Paseo Translate settings.");
  }
  const model = settings.model.trim();
  if (!model) {
    throw new Error("Model name is empty. Configure it in Paseo Translate settings.");
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (settings.apiKey.trim()) {
    headers["x-api-key"] = settings.apiKey.trim();
  }

  const resp = await fetchWithTimeout(
    fetchImpl,
    endpoint,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 8192,
        temperature: 0.1,
        system: systemPrompt,
        messages: [{ role: "user", content: chunk }],
      }),
    },
    settings.timeoutMs,
  );

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => "");
    throw new Error(`Anthropic API HTTP ${resp.status}: ${bodyText.slice(0, 260) || resp.statusText}`);
  }

  const data = (await resp.json()) as {
    content?: Array<{ type?: string; text?: string }>;
  };
  const text = (data.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("");

  if (!text.trim()) {
    throw new Error("Anthropic API returned an empty translation response.");
  }
  return stripAccidentalOuterFence(chunk, text);
}

const GOOGLE_ENDPOINTS = [
  "https://translate.googleapis.com/translate_a/single",
  "https://clients5.google.com/translate_a/t",
];

async function callGoogleTranslateSingle(
  fetchImpl: FetchLike,
  text: string,
  googleLangCode: string,
  timeoutMs: number,
): Promise<string> {
  let lastError: unknown;
  for (const base of GOOGLE_ENDPOINTS) {
    try {
      const isSingle = base.includes("translate_a/single");
      const params = isSingle
        ? new URLSearchParams({
            client: "gtx",
            sl: "auto",
            tl: googleLangCode,
            dt: "t",
            q: text,
          })
        : new URLSearchParams({
            client: "dict-chrome-ex",
            sl: "auto",
            tl: googleLangCode,
            q: text,
          });

      const resp = await fetchWithTimeout(
        fetchImpl,
        `${base}?${params.toString()}`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            "User-Agent": "Mozilla/5.0",
          },
        },
        timeoutMs,
      );

      if (!resp.ok) {
        lastError = new Error(`Free MT HTTP ${resp.status}`);
        continue;
      }

      const payload = (await resp.json()) as unknown;
      if (isSingle && Array.isArray(payload) && Array.isArray(payload[0])) {
        const joined = (payload[0] as unknown[])
          .map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : ""))
          .join("");
        if (joined) return joined;
      } else if (Array.isArray(payload)) {
        const first = payload[0];
        if (typeof first === "string" && first) return first;
        if (Array.isArray(first) && typeof first[0] === "string" && first[0]) return first[0];
      }
      lastError = new Error("Free MT returned unexpected payload.");
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Free translation service is unreachable. Configure an LLM API in settings.");
}

async function translateViaFreeEngine(
  fetchImpl: FetchLike,
  markdown: string,
  targetLang: string,
  timeoutMs: number,
): Promise<string> {
  const { googleCode } = describeTargetLanguage(targetLang);
  const SEPARATOR = "\n@@PSEP99@@\n";

  return translateMarkdownWithProtection(markdown, async (batch) => {
    if (batch.length === 1) {
      const single = await callGoogleTranslateSingle(fetchImpl, batch[0]!, googleCode, timeoutMs);
      return [single];
    }

    const joined = batch.join(SEPARATOR);
    const translatedJoined = await callGoogleTranslateSingle(
      fetchImpl,
      joined,
      googleCode,
      timeoutMs,
    );
    // Anchor on "@" (no leading/trailing `\n?\s*`): every part is trimmed below anyway, and a
    // leading whitespace prefix made each position of a long whitespace run rescan it (O(n^2)).
    const splitParts = translatedJoined.split(/@\s*@\s*P\s*S\s*E\s*P\s*9\s*9\s*@\s*@/i);
    if (splitParts.length === batch.length) {
      return splitParts.map((s) => s.trim());
    }

    // Fallback to per-slot translation if MT altered batch separators
    const results: string[] = [];
    for (const item of batch) {
      results.push(await callGoogleTranslateSingle(fetchImpl, item, googleCode, timeoutMs));
    }
    return results;
  });
}

export async function lookupCachedTranslation(input: {
  text: string;
  sourceType: TranslateSourceType;
  targetLang?: TranslateSettings["targetLang"];
  settings: TranslateSettings;
  cache: TranslationCacheStore;
}): Promise<{
  found: boolean;
  translatedText?: string;
  engineUsed?: ResolvedEngineKind;
  modelUsed?: string;
  targetLang?: string;
}> {
  const effectiveLang = resolveEffectiveTargetLang(
    input.targetLang ?? input.settings.targetLang,
    input.text,
  );
  const { kind } = resolveActiveEngine(input.settings);
  const engineSignature = computeEngineSignature(input.settings, kind);
  const key = computeTranslationCacheKey({
    text: input.text,
    sourceType: input.sourceType,
    targetLang: effectiveLang,
    engineSignature,
  });
  const hit = await input.cache.get(key);
  if (!hit) return { found: false };
  return {
    found: true,
    translatedText: hit.translatedText,
    engineUsed: hit.engineUsed,
    modelUsed: hit.modelUsed,
    targetLang: hit.targetLang,
  };
}

type TranslateBlockInput = {
  text: string;
  sourceType: TranslateSourceType;
  targetLang?: TranslateSettings["targetLang"];
  forceRefresh?: boolean;
  settings: TranslateSettings;
  cache: TranslationCacheStore;
  fetchImpl?: FetchLike;
};

// In-flight translations per cache store, keyed by cache key. Identical concurrent requests
// (same block translated from desktop + mobile, double clicks, repeated short replies) share
// one upstream LLM / MT call instead of each paying for its own.
const inFlightByCache = new WeakMap<
  TranslationCacheStore,
  Map<string, Promise<TranslateExecutionResult>>
>();

export async function translateMarkdownBlock(
  input: TranslateBlockInput,
): Promise<TranslateExecutionResult> {
  const startedAt = Date.now();
  const effectiveLang = resolveEffectiveTargetLang(
    input.targetLang ?? input.settings.targetLang,
    input.text,
  );
  const { kind } = resolveActiveEngine(input.settings);
  const engineSignature = computeEngineSignature(input.settings, kind);
  const cacheKey = computeTranslationCacheKey({
    text: input.text,
    sourceType: input.sourceType,
    targetLang: effectiveLang,
    engineSignature,
  });

  let inFlight = inFlightByCache.get(input.cache);
  if (!inFlight) {
    inFlight = new Map();
    inFlightByCache.set(input.cache, inFlight);
  }

  if (!input.forceRefresh) {
    const cached = await input.cache.get(cacheKey);
    if (cached) {
      return {
        ok: true,
        translatedText: cached.translatedText,
        engineUsed: cached.engineUsed,
        modelUsed: cached.modelUsed,
        targetLang: cached.targetLang,
        cached: true,
        durationMs: Date.now() - startedAt,
      };
    }
    const pending = inFlight.get(cacheKey);
    if (pending) {
      const shared = await pending;
      return { ...shared, durationMs: Date.now() - startedAt };
    }
  }

  // forceRefresh never joins an existing request, but later non-forced callers may join it
  const run = runUncachedTranslation(input, {
    startedAt,
    effectiveLang,
    kind,
    cacheKey,
  });
  inFlight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(cacheKey) === run) inFlight.delete(cacheKey);
  }
}

async function runUncachedTranslation(
  input: TranslateBlockInput,
  ctx: {
    startedAt: number;
    effectiveLang: Exclude<TranslateSettings["targetLang"], "auto">;
    kind: ResolvedEngineKind;
    cacheKey: string;
  },
): Promise<TranslateExecutionResult> {
  const { startedAt, effectiveLang, kind, cacheKey } = ctx;
  const fetchImpl = input.fetchImpl ?? fetch;

  try {
    let translatedText: string;
    const modelUsed = kind === "free" ? "google-free" : input.settings.model.trim();

    if (kind === "free") {
      translatedText = await translateViaFreeEngine(
        fetchImpl,
        input.text,
        effectiveLang,
        input.settings.timeoutMs,
      );
    } else {
      const systemPrompt = buildLlmTranslationSystemPrompt({
        sourceType: input.sourceType,
        targetLang: effectiveLang,
        preserveTechnicalTerms: input.settings.preserveTechnicalTerms,
        customPrompt: input.settings.customPrompt,
      });
      const chunks = splitMarkdownIntoSafeChunks(input.text, 12_000);
      const translatedChunks: string[] = [];
      for (const chunk of chunks) {
        const chunkOut =
          kind === "anthropic"
            ? await callAnthropicChunk(fetchImpl, input.settings, systemPrompt, chunk)
            : await callOpenAiChunk(fetchImpl, input.settings, systemPrompt, chunk);
        translatedChunks.push(chunkOut);
      }
      translatedText = translatedChunks.join("\n\n");

      // Safety check: if LLM ever dropped a closing code fence, auto-balance it
      if (countCodeFenceDelimiters(translatedText) % 2 === 1) {
        translatedText = `${translatedText}\n\`\`\``;
      }
    }

    // A failed cache persist must not discard a translation the user already paid for
    await input.cache
      .set({
        key: cacheKey,
        translatedText,
        engineUsed: kind,
        modelUsed,
        targetLang: effectiveLang,
      })
      .catch(() => undefined);

    return {
      ok: true,
      translatedText,
      engineUsed: kind,
      modelUsed,
      targetLang: effectiveLang,
      cached: false,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === "AbortError"
          ? `Translation timed out after ${Math.round(input.settings.timeoutMs / 1000)}s.`
          : err.message
        : String(err);
    return {
      ok: false,
      engineUsed: kind,
      targetLang: effectiveLang,
      durationMs: Date.now() - startedAt,
      error: message,
    };
  }
}
