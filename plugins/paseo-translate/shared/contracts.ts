import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const TRANSLATE_TIMELINE_KIND = "paseo-translate-block" as const;
export const TRANSLATE_TIMELINE_VERSION = 1 as const;

export const TranslateSourceTypeSchema = z.enum(["reasoning", "assistant_message"]);
export type TranslateSourceType = z.infer<typeof TranslateSourceTypeSchema>;

export const TranslateEngineSchema = z.enum(["auto", "openai", "anthropic", "free"]);
export type TranslateEngine = z.infer<typeof TranslateEngineSchema>;

export const LlmProtocolSchema = z.enum(["auto", "openai", "anthropic"]);
export type LlmProtocol = z.infer<typeof LlmProtocolSchema>;

export const TargetLangSchema = z.enum(["zh-CN", "zh-TW", "en", "ja", "ko", "auto"]);
export type TargetLang = z.infer<typeof TargetLangSchema>;

export const DefaultDisplayModeSchema = z.enum(["translated", "bilingual"]);
export type DefaultDisplayMode = z.infer<typeof DefaultDisplayModeSchema>;

export const TranslateSettingsSchema = z.object({
  engine: TranslateEngineSchema.default("auto"),
  llmProtocol: LlmProtocolSchema.default("auto"),
  apiBaseUrl: z.string().default(""),
  apiKey: z.string().default(""),
  model: z.string().default(""),
  targetLang: TargetLangSchema.default("zh-CN"),
  defaultDisplayMode: DefaultDisplayModeSchema.default("translated"),
  enableOnReasoning: z.boolean().default(true),
  enableOnAssistant: z.boolean().default(true),
  autoExpandReasoning: z.boolean().default(false),
  preserveTechnicalTerms: z.boolean().default(true),
  customPrompt: z.string().default(""),
  timeoutMs: z.number().int().min(5_000).max(120_000).default(45_000),
});

export type TranslateSettings = z.infer<typeof TranslateSettingsSchema>;

export const DEFAULT_TRANSLATE_SETTINGS: TranslateSettings = {
  engine: "auto",
  llmProtocol: "auto",
  apiBaseUrl: "",
  apiKey: "",
  model: "",
  targetLang: "zh-CN",
  defaultDisplayMode: "translated",
  enableOnReasoning: true,
  enableOnAssistant: true,
  autoExpandReasoning: false,
  preserveTechnicalTerms: true,
  customPrompt: "",
  timeoutMs: 45_000,
};

export const translateSettings = defineSettings({
  id: "translate-settings",
  scope: "host",
  version: 1,
  schema: TranslateSettingsSchema,
  migrate(values) {
    if (!values || typeof values !== "object") return DEFAULT_TRANSLATE_SETTINGS;
    return TranslateSettingsSchema.parse(values);
  },
});

export const TranslateBlockDataSchema = z.object({
  sourceType: TranslateSourceTypeSchema,
  text: z.string(),
});

export type TranslateBlockData = z.infer<typeof TranslateBlockDataSchema>;

export const translateTextRpc = defineRpc({
  name: "paseo-translate.translate",
  input: z.object({
    text: z.string().min(1),
    sourceType: TranslateSourceTypeSchema,
    targetLang: TargetLangSchema.optional(),
    forceRefresh: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    translatedText: z.string().optional(),
    engineUsed: z.enum(["openai", "anthropic", "free"]).optional(),
    modelUsed: z.string().optional(),
    targetLang: z.string(),
    cached: z.boolean().optional(),
    durationMs: z.number().optional(),
    error: z.string().optional(),
  }),
});

export const lookupCachedTranslationRpc = defineRpc({
  name: "paseo-translate.lookup-cache",
  input: z.object({
    text: z.string().min(1),
    sourceType: TranslateSourceTypeSchema,
    targetLang: TargetLangSchema.optional(),
  }),
  output: z.object({
    found: z.boolean(),
    translatedText: z.string().optional(),
    engineUsed: z.enum(["openai", "anthropic", "free"]).optional(),
    modelUsed: z.string().optional(),
    targetLang: z.string().optional(),
  }),
});

export const testTranslateConfigRpc = defineRpc({
  name: "paseo-translate.test-config",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    engineUsed: z.enum(["openai", "anthropic", "free"]).optional(),
    modelUsed: z.string().optional(),
    sampleOutput: z.string().optional(),
    durationMs: z.number().optional(),
    error: z.string().optional(),
  }),
});

export const clearTranslationCacheRpc = defineRpc({
  name: "paseo-translate.clear-cache",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    cleared: z.number().int(),
  }),
});

export function describeTargetLanguage(lang: string): {
  englishName: string;
  googleCode: string;
} {
  switch (lang) {
    case "zh-TW":
      return { englishName: "Traditional Chinese (繁體中文)", googleCode: "zh-TW" };
    case "en":
      return { englishName: "English", googleCode: "en" };
    case "ja":
      return { englishName: "Japanese (日本語)", googleCode: "ja" };
    case "ko":
      return { englishName: "Korean (한국어)", googleCode: "ko" };
    case "zh-CN":
    default:
      return { englishName: "Simplified Chinese (简体中文)", googleCode: "zh-CN" };
  }
}
