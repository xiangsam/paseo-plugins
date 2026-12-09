import {
  type PluginSurfaceProps,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ProviderIcon,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Keyboard, Pressable, Text, View } from "react-native";
import {
  personalBotSettings,
  type PersonalBotSettings,
  type SenseGuardMode,
  type WorkerPermissionPolicy,
} from "../shared/contracts";
import {
  formatShortModelLabel,
  ModelPickerPanel,
  useHostModels,
} from "./model-picker";
import { messages } from "./translations";

function splitSpec(spec: string): { provider: string; modelId: string } {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash >= 0) {
    return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
  }
  return { provider: trimmed, modelId: "" };
}

export function PersonalBotSettingsScreen({ theme, host, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const state = useSettings(personalBotSettings);
  const hostModels = useHostModels(host.id);
  const [openPicker, setOpenPicker] = useState<"none" | "commander" | "worker">("none");

  const update = useCallback(
    (patch: Partial<PersonalBotSettings>) => {
      if (state.status !== "ready") return;
      void state.save({ ...state.values, ...patch }, state.revision);
    },
    [state],
  );

  const labelBySpec = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of hostModels.choices) {
      map.set(c.fullSpec, c.label);
    }
    return map;
  }, [hostModels.choices]);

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
  const renderModelButton = (
    spec: string,
    emptyLabel: string,
    target: "commander" | "worker",
  ) => {
    const parsed = splitSpec(spec);
    const displayLabel = spec
      ? labelBySpec.get(spec) || formatShortModelLabel(parsed.provider, parsed.modelId || null)
      : emptyLabel;
    return (
      <Pressable
        disabled={state.saving}
        onPress={() => {
          Keyboard.dismiss();
          setOpenPicker(target);
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          paddingHorizontal: 11,
          paddingVertical: 7,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
          maxWidth: 260,
        })}
      >
        {parsed.provider && ProviderIcon ? (
          <ProviderIcon
            provider={parsed.provider}
            hostId={host.id}
            size={13.5}
            color={theme.colors.foreground}
          />
        ) : (
          <Icon name="Sparkles" size={13} color={theme.colors.foregroundMuted} />
        )}
        <Text
          style={{
            color: spec ? theme.colors.foreground : theme.colors.foregroundMuted,
            fontSize: 12.5,
            flexShrink: 1,
          }}
          numberOfLines={1}
        >
          {displayLabel}
        </Text>
        <Icon name="ChevronDown" size={12.5} color={theme.colors.foregroundMuted} />
      </Pressable>
    );
  };

  const permissionOptions: ReadonlyArray<{ label: string; value: WorkerPermissionPolicy }> = [
    { value: "auto", label: t("workerPermAuto") },
    { value: "full", label: t("workerPermFull") },
    { value: "default", label: t("workerPermDefault") },
  ];

  const senseGuardOptions: ReadonlyArray<{ label: string; value: SenseGuardMode }> = [
    { value: "balanced", label: t("senseGuardBalanced") },
    { value: "strict", label: t("senseGuardStrict") },
    { value: "off", label: t("senseGuardOff") },
  ];

  const isCommanderPicker = openPicker === "commander";
  const modalTitle = isCommanderPicker
    ? t("settingProviderLabel")
    : t("settingWorkerProviderLabel");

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

          <SettingsRow
            label={t("settingProviderLabel")}
            hint={t("settingProviderHint")}
          >
            {renderModelButton(values.provider, t("modelAutoFollowRecent"), "commander")}
          </SettingsRow>

          <SettingsRow
            label={t("settingWorkerProviderLabel")}
            hint={t("settingWorkerProviderHint")}
          >
            {renderModelButton(values.workerProvider, t("modelFollowCommander"), "worker")}
          </SettingsRow>

          <SettingsSelect<WorkerPermissionPolicy>
            label={t("settingWorkerPermLabel")}
            hint={t("settingWorkerPermHint")}
            value={values.workerPermissionMode}
            options={permissionOptions}
            disabled={state.saving}
            onValueChange={(workerPermissionMode) => update({ workerPermissionMode })}
          />

          <SettingsSwitch
            label={t("settingConfirmDispatchLabel")}
            hint={t("settingConfirmDispatchHint")}
            value={values.confirmWorkerDispatch}
            disabled={state.saving}
            onValueChange={(confirmWorkerDispatch) => update({ confirmWorkerDispatch })}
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
          <SettingsSelect<SenseGuardMode>
            label={t("settingSenseGuardLabel")}
            hint={t("settingSenseGuardHint")}
            value={values.senseGuard}
            options={senseGuardOptions}
            disabled={state.saving}
            onValueChange={(senseGuard) => update({ senseGuard })}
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
          <SettingsInput
            label={t("settingRemoteSshLabel")}
            hint={t("settingRemoteSshHint")}
            initialValue={values.remoteSshHosts}
            disabled={state.saving}
            onChangeText={(remoteSshHosts) => update({ remoteSshHosts })}
          />
        </SettingsCard>
      </SettingsSection>

      {/* Native Paseo Modal / Mobile Sheet for clean model selection */}
      <Modal
        title={modalTitle}
        icon={<Icon name="Sparkles" size={16} color={theme.colors.accent} />}
        open={openPicker !== "none"}
        onOpenChange={(open) => {
          if (!open) setOpenPicker("none");
        }}
      >
        <Modal.Content
          scrollable={false}
          style={{ flex: 1, padding: 0 }}
          contentContainerStyle={{ flex: 1, padding: 0, gap: 0 }}
        >
          <ModelPickerPanel
            theme={theme}
            hostId={host.id}
            loading={hostModels.loading}
            choices={hostModels.choices}
            providers={hostModels.providers}
            currentSpec={isCommanderPicker ? values.provider : values.workerProvider}
            compact={layout.compact}
            variant="modal"
            allowClearLabel={
              isCommanderPicker ? t("modelAutoFollowRecent") : t("modelFollowCommander")
            }
            onClear={() => {
              setOpenPicker("none");
              update(isCommanderPicker ? { provider: "" } : { workerProvider: "" });
            }}
            onSelect={(choice) => {
              setOpenPicker("none");
              update(
                isCommanderPicker
                  ? { provider: choice.fullSpec }
                  : { workerProvider: choice.fullSpec },
              );
            }}
          />
        </Modal.Content>
      </Modal>
    </View>
  );
}
