import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useRef, useState } from "react";
import { View } from "react-native";
import {
  clearTranslationCacheRpc,
  DEFAULT_TRANSLATE_SETTINGS,
  testTranslateConfigRpc,
  translateSettings,
  type TranslateSettings,
} from "../shared/contracts";
import { messages } from "./translations";

export function TranslateSettingsScreen(_props: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const state = useSettings(translateSettings);
  const callTest = useRpc(testTranslateConfigRpc);
  const callClearCache = useRpc(clearTranslationCacheRpc);
  const [testing, setTesting] = useState(false);
  const [clearing, setClearing] = useState(false);

  const values: TranslateSettings =
    state.status === "ready" ? state.values : DEFAULT_TRANSLATE_SETTINGS;
  const revision = state.status === "ready" ? state.revision : "";

  const valuesRef = useRef(values);
  valuesRef.current = values;
  const revisionRef = useRef(revision);
  revisionRef.current = revision;

  const patchSetting = useCallback(
    <K extends keyof TranslateSettings>(key: K, nextValue: TranslateSettings[K]) => {
      if (state.status !== "ready") return;
      const merged: TranslateSettings = {
        ...valuesRef.current,
        [key]: nextValue,
      };
      valuesRef.current = merged;
      void state.save(merged, revisionRef.current);
    },
    [state],
  );

  const handleTestConnection = useCallback(async () => {
    if (testing) return;
    setTesting(true);
    try {
      const res = await callTest({});
      if (res.ok) {
        toast.show(
          `${t("testSuccessPrefix")} (${res.engineUsed ?? "auto"}${res.modelUsed ? ` · ${res.modelUsed}` : ""}): ${res.sampleOutput ?? ""}`,
          { variant: "success", durationMs: 4500 },
        );
      } else {
        toast.error(`${t("testFailedPrefix")}: ${res.error ?? "Unknown error"}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  }, [callTest, t, testing, toast]);

  const handleClearCache = useCallback(async () => {
    if (clearing) return;
    setClearing(true);
    try {
      const res = await callClearCache({});
      toast.show(`${t("clearedCachePrefix")}${res.cleared}`, {
        variant: "success",
        durationMs: 2500,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  }, [callClearCache, clearing, t, toast]);

  return (
    <ScrollView style={{ flex: 1 }}>
      <View style={{ padding: 16, gap: 20, maxWidth: 760 }}>
        <SettingsSection title={t("sectionEngine")}>
          <SettingsCard>
            <SettingsSelect
              label={t("engineLabel")}
              hint={t("engineHint")}
              value={values.engine}
              options={[
                { value: "auto", label: t("engineAuto") },
                { value: "openai", label: t("engineOpenAi") },
                { value: "anthropic", label: t("engineAnthropic") },
                { value: "free", label: t("engineFree") },
              ]}
              onValueChange={(v) => patchSetting("engine", v)}
              disabled={state.status !== "ready"}
            />

            {values.engine === "auto" ? (
              <SettingsSelect
                label={t("protocolLabel")}
                value={values.llmProtocol}
                options={[
                  { value: "auto", label: t("protocolAuto") },
                  { value: "openai", label: t("protocolOpenAi") },
                  { value: "anthropic", label: t("protocolAnthropic") },
                ]}
                onValueChange={(v) => patchSetting("llmProtocol", v)}
                disabled={state.status !== "ready"}
              />
            ) : null}

            {values.engine !== "free" ? (
              <>
                <SettingsInput
                  label={t("apiBaseUrlLabel")}
                  hint={t("apiBaseUrlHint")}
                  initialValue={values.apiBaseUrl}
                  placeholder={t("apiBaseUrlPlaceholder")}
                  onChangeText={(txt) => patchSetting("apiBaseUrl", txt.trim())}
                  disabled={state.status !== "ready"}
                />
                <SettingsInput
                  label={t("apiKeyLabel")}
                  hint={t("apiKeyHint")}
                  initialValue={values.apiKey}
                  placeholder={t("apiKeyPlaceholder")}
                  secureTextEntry
                  onChangeText={(txt) => patchSetting("apiKey", txt.trim())}
                  disabled={state.status !== "ready"}
                />
                <SettingsInput
                  label={t("modelLabel")}
                  hint={t("modelHint")}
                  initialValue={values.model}
                  placeholder={t("modelPlaceholder")}
                  onChangeText={(txt) => patchSetting("model", txt.trim())}
                  disabled={state.status !== "ready"}
                />
              </>
            ) : null}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("sectionBehavior")}>
          <SettingsCard>
            <SettingsSelect
              label={t("targetLangLabel")}
              hint={t("targetLangHint")}
              value={values.targetLang}
              options={[
                { value: "zh-CN", label: t("langZhCN") },
                { value: "zh-TW", label: t("langZhTW") },
                { value: "en", label: t("langEn") },
                { value: "ja", label: t("langJa") },
                { value: "ko", label: t("langKo") },
                { value: "auto", label: t("langAuto") },
              ]}
              onValueChange={(v) => patchSetting("targetLang", v)}
              disabled={state.status !== "ready"}
            />

            <SettingsSelect
              label={t("displayModeLabel")}
              hint={t("displayModeHint")}
              value={values.defaultDisplayMode}
              options={[
                { value: "translated", label: t("displayTranslated") },
                { value: "bilingual", label: t("displayBilingual") },
              ]}
              onValueChange={(v) => patchSetting("defaultDisplayMode", v)}
              disabled={state.status !== "ready"}
            />

            <SettingsSwitch
              label={t("enableReasoningLabel")}
              hint={t("enableReasoningHint")}
              value={values.enableOnReasoning}
              onValueChange={(v) => patchSetting("enableOnReasoning", v)}
              disabled={state.status !== "ready"}
            />

            <SettingsSwitch
              label={t("enableAssistantLabel")}
              hint={t("enableAssistantHint")}
              value={values.enableOnAssistant}
              onValueChange={(v) => patchSetting("enableOnAssistant", v)}
              disabled={state.status !== "ready"}
            />

            <SettingsSwitch
              label={t("autoExpandReasoningLabel")}
              hint={t("autoExpandReasoningHint")}
              value={values.autoExpandReasoning}
              onValueChange={(v) => patchSetting("autoExpandReasoning", v)}
              disabled={state.status !== "ready"}
            />

            <SettingsSwitch
              label={t("preserveTermsLabel")}
              hint={t("preserveTermsHint")}
              value={values.preserveTechnicalTerms}
              onValueChange={(v) => patchSetting("preserveTechnicalTerms", v)}
              disabled={state.status !== "ready"}
            />

            <SettingsInput
              label={t("customPromptLabel")}
              hint={t("customPromptHint")}
              initialValue={values.customPrompt}
              placeholder={t("customPromptPlaceholder")}
              onChangeText={(txt) => patchSetting("customPrompt", txt)}
              disabled={state.status !== "ready"}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("sectionTools")}>
          <SettingsCard>
            <SettingsAction
              label={t("testConnectionLabel")}
              hint={t("testConnectionHint")}
              actionLabel={testing ? t("testingConnection") : t("testConnectionAction")}
              onPress={() => void handleTestConnection()}
              disabled={testing}
            />
            <SettingsAction
              label={t("clearCacheLabel")}
              hint={t("clearCacheHint")}
              actionLabel={t("clearCacheAction")}
              onPress={() => void handleClearCache()}
              disabled={clearing}
            />
          </SettingsCard>
        </SettingsSection>
      </View>
    </ScrollView>
  );
}
