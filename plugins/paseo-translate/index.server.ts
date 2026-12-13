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

  // Opening a long conversation fires one passive lookup RPC per completed block; memoize the
  // settings read instead of hitting the settings store thousands of times. The subscription
  // keeps it fresh; non-ready states just invalidate so the next call re-reads.
  let settingsMemo: Promise<TranslateSettings> | null = null;
  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    settingsMemo = state.status === "ready" ? Promise.resolve(state.values) : null;
  });

  const readSettings = (): Promise<TranslateSettings> => {
    if (settingsMemo) return settingsMemo;
    const pending = settingsHandle
      .read()
      .then((state) => (state.status === "ready" ? state.values : DEFAULT_TRANSLATE_SETTINGS));
    settingsMemo = pending;
    // Only memoize successful ready reads; retry on failure or a not-yet-ready store
    pending.then(
      (values) => {
        if (settingsMemo === pending && values === DEFAULT_TRANSLATE_SETTINGS) settingsMemo = null;
      },
      () => {
        if (settingsMemo === pending) settingsMemo = null;
      },
    );
    return pending;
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

  return async () => {
    await unsubscribeSettings();
    await cache.flush();
  };
};

export default contribute;
