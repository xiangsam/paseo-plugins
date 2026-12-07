import {
  type PluginSurfaceProps,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import {
  type PaseoPlacement,
  tuiHandoffSettings,
  type TuiHandoffSettings,
  type TuiTarget,
} from "../shared/contracts";
import { messages } from "./translations";

export function TuiHandoffSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const state = useSettings(tuiHandoffSettings);

  const update = useCallback(
    (patch: Partial<TuiHandoffSettings>) => {
      if (state.status !== "ready") return;
      void state.save({ ...state.values, ...patch }, state.revision);
    },
    [state],
  );

  const targetOptions = useMemo(
    () =>
      [
        { value: "paseo", label: t("targetPaseo") },
        { value: "rex", label: t("targetRex") },
        { value: "herdr", label: t("targetHerdr") },
      ] as const,
    [t],
  );

  const placementOptions = useMemo(
    () =>
      [
        { value: "focused", label: t("placementFocused") },
        { value: "beside", label: t("placementBeside") },
      ] as const,
    [t],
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

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title={t("settingsSection")}>
        <SettingsCard>
          <SettingsSelect<TuiTarget>
            label={t("settingDefaultTargetLabel")}
            hint={t("settingDefaultTargetHint")}
            value={state.values.defaultTarget}
            options={targetOptions}
            disabled={state.saving}
            onValueChange={(defaultTarget) => update({ defaultTarget })}
          />
          <SettingsSelect<PaseoPlacement>
            label={t("settingPlacementLabel")}
            hint={t("settingPlacementHint")}
            value={state.values.paseoPlacement}
            options={placementOptions}
            disabled={state.saving}
            onValueChange={(paseoPlacement) => update({ paseoPlacement })}
          />
          <SettingsSwitch
            label={t("settingDetachLabel")}
            hint={t("settingDetachHint")}
            value={state.values.cancelRunningBeforeHandoff}
            disabled={state.saving}
            onValueChange={(cancelRunningBeforeHandoff) => update({ cancelRunningBeforeHandoff })}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
