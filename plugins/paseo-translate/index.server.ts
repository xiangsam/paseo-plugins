import type { PluginServerContribution } from "@getpaseo/plugin/server";
import {
  clearTranslationCacheRpc,
  DEFAULT_TRANSLATE_SETTINGS,
  lookupCachedTranslationRpc,
  testTranslateConfigRpc,
  translateSettings,
  translateTextRpc,
  type TranslateSettings,
} from "./shared/contracts";
import { TranslationCacheStore } from "./server/cache-store";
import { lookupCachedTranslation, translateMarkdownBlock } from "./server/translator";

const contribute: PluginServerContribution = (server) => {
  const settingsHandle = server.registerSettings(translateSettings);
  const cache = new TranslationCacheStore();

  const readSettings = async (): Promise<TranslateSettings> => {
    const state = await settingsHandle.read();
    return state.status === "ready" ? state.values : DEFAULT_TRANSLATE_SETTINGS;
  };

  server.handle(translateTextRpc, async (input) => {
    const settings = await readSettings();
    return translateMarkdownBlock({
      text: input.text,
      sourceType: input.sourceType,
      targetLang: input.targetLang,
      forceRefresh: input.forceRefresh,
      settings,
      cache,
    });
  });

  server.handle(lookupCachedTranslationRpc, async (input) => {
    const settings = await readSettings();
    return lookupCachedTranslation({
      text: input.text,
      sourceType: input.sourceType,
      targetLang: input.targetLang,
      settings,
      cache,
    });
  });

  server.handle(testTranslateConfigRpc, async () => {
    const settings = await readSettings();
    const sample =
      "Completed refactoring `cacheStore.ts`: **100% of unit tests passed** with zero regressions.";
    const res = await translateMarkdownBlock({
      text: sample,
      sourceType: "assistant_message",
      forceRefresh: true,
      settings,
      cache,
    });
    return {
      ok: res.ok,
      engineUsed: res.engineUsed,
      modelUsed: res.modelUsed,
      sampleOutput: res.translatedText,
      durationMs: res.durationMs,
      error: res.error,
    };
  });

  server.handle(clearTranslationCacheRpc, async () => {
    const cleared = await cache.clear();
    return { ok: true, cleared };
  });

  return () => {
    // Nothing to tear down
  };
};

export default contribute;
