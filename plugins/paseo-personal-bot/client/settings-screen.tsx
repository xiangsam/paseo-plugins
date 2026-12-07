import {
  type PluginSurfaceProps,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useCallback } from "react";
import { Text, View } from "react-native";
import {
  personalBotSettings,
  type PersonalBotSettings,
} from "../shared/contracts";
import { messages } from "./translations";

export function PersonalBotSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const state = useSettings(personalBotSettings);

  const update = useCallback(
    (patch: Partial<PersonalBotSettings>) => {
      if (state.status !== "ready") return;
      void state.save({ ...state.values, ...patch }, state.revision);
    },
    [state],
  );

  if (state.status === "loading") {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>Loading...</Text>
      </View>
    );
  }

  if (state.status !== "ready") {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{state.error}</Text>
      </View>
    );
  }

  const values = state.values;

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title={t("settingsSectionCore")}>
        <SettingsCard>
          <SettingsInput
            label={t("settingBotNameLabel")}
            hint={t("settingBotNameHint")}
            initialValue={values.botName}
            disabled={state.saving}
            onChangeText={(botName) => update({ botName })}
          />
          <SettingsInput
            label={t("settingProviderLabel")}
            hint={t("settingProviderHint")}
            initialValue={values.provider}
            placeholder="e.g. pi/..., claude, codex"
            disabled={state.saving}
            onChangeText={(provider) => update({ provider })}
          />
          <SettingsInput
            label={t("settingWorkerProviderLabel")}
            hint={t("settingWorkerProviderHint")}
            initialValue={values.workerProvider}
            placeholder="e.g. pi/..., claude, codex"
            disabled={state.saving}
            onChangeText={(workerProvider) => update({ workerProvider })}
          />
          <SettingsInput
            label={t("settingCustomPromptLabel")}
            hint={t("settingCustomPromptHint")}
            initialValue={values.customInstructions}
            disabled={state.saving}
            onChangeText={(customInstructions) => update({ customInstructions })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settingsSectionLifecycle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settingAutoReportLabel")}
            hint={t("settingAutoReportHint")}
            value={values.autoReportWorkers}
            disabled={state.saving}
            onValueChange={(autoReportWorkers) => update({ autoReportWorkers })}
          />
          <SettingsSwitch
            label={t("settingAutoWakeLabel")}
            hint={t("settingAutoWakeHint")}
            value={values.autoWakeCommander}
            disabled={state.saving}
            onValueChange={(autoWakeCommander) => update({ autoWakeCommander })}
          />
          <SettingsSwitch
            label={t("settingNotifyLabel")}
            hint={t("settingNotifyHint")}
            value={values.notifyOnWorkerEvent}
            disabled={state.saving}
            onValueChange={(notifyOnWorkerEvent) => update({ notifyOnWorkerEvent })}
          />
          <SettingsInput
            label={t("settingStaleHoursLabel")}
            hint={t("settingStaleHoursHint")}
            initialValue={String(values.staleWorkspaceHours)}
            disabled={state.saving}
            onChangeText={(raw) => {
              const num = Number.parseInt(raw.trim(), 10);
              if (Number.isFinite(num) && num >= 1 && num <= 720) {
                update({ staleWorkspaceHours: num });
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
