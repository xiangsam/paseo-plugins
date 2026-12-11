import type { PluginClientContribution } from "@getpaseo/plugin/client";
import {
  TRANSLATE_TIMELINE_KIND,
  TRANSLATE_TIMELINE_VERSION,
  TranslateBlockDataSchema,
} from "./shared/contracts";
import { TranslateSettingsScreen } from "./client/settings-screen";
import { TranslateBlockRenderer } from "./client/translate-block";
import { messages } from "./client/translations";

const TRANSLATE_REASONING_CLAIM_KEY = "__paseoTranslateCompletedReasoningRefCount";

function adjustCompletedReasoningClaim(delta: 1 | -1): void {
  const g = globalThis as Record<string, unknown>;
  const cur = typeof g[TRANSLATE_REASONING_CLAIM_KEY] === "number"
    ? (g[TRANSLATE_REASONING_CLAIM_KEY] as number)
    : 0;
  const next = Math.max(0, cur + delta);
  g[TRANSLATE_REASONING_CLAIM_KEY] = next;
}

const contribute: PluginClientContribution = (client) => {
  const cleanups: Array<() => void | Promise<void>> = [];

  cleanups.push(
    client.addSettingsScreen({
      id: "translate-settings",
      title: messages.message("settingsTitle"),
      icon: "Languages",
      Component: TranslateSettingsScreen,
    }),
  );

  // Register native cross-platform renderer for completed thinking & reply blocks
  cleanups.push(
    client.addTimelineRenderer({
      kind: TRANSLATE_TIMELINE_KIND,
      version: TRANSLATE_TIMELINE_VERSION,
      schema: TranslateBlockDataSchema,
      Component: TranslateBlockRenderer,
    }),
  );

  // Completed thinking (reasoning) blocks only — leave streaming phase 100% native
  cleanups.push(
    client.addTimelineTransformer({
      id: "paseo-translate-reasoning",
      query: { itemType: "reasoning" },
      transform({ item, phase }) {
        if (phase !== "complete") return undefined;
        if (!item.text || !item.text.trim()) return undefined;
        return {
          items: [
            {
              type: "plugin",
              kind: TRANSLATE_TIMELINE_KIND,
              version: TRANSLATE_TIMELINE_VERSION,
              data: {
                sourceType: "reasoning",
                text: item.text,
              },
            },
          ],
        };
      },
    }),
  );

  // Completed assistant reply blocks only — leave streaming phase 100% native
  cleanups.push(
    client.addTimelineTransformer({
      id: "paseo-translate-assistant",
      query: { itemType: "assistant_message" },
      transform({ item, phase }) {
        if (phase !== "complete") return undefined;
        if (!item.text || !item.text.trim()) return undefined;
        return {
          items: [
            {
              type: "plugin",
              kind: TRANSLATE_TIMELINE_KIND,
              version: TRANSLATE_TIMELINE_VERSION,
              data: {
                sourceType: "assistant_message",
                text: item.text,
              },
            },
          ],
        };
      },
    }),
  );

  // Only signal paseo-obsidian-prism AFTER every renderer/transformer succeeded!
  adjustCompletedReasoningClaim(1);
  cleanups.push(() => adjustCompletedReasoningClaim(-1));

  return () => {
    for (const cleanup of cleanups) {
      void cleanup();
    }
  };
};

export default contribute;
