import {
  type PluginSurfaceProps,
  useHosts,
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
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Keyboard, Platform, Pressable, Text, View } from "react-native";
import {
  DEFAULT_WORKER_PROFILES,
  personalBotSettings,
  type PersonalBotSettings,
  type SenseGuardMode,
  type TaskRiskLevel,
  type WorkerPermissionPolicy,
  type WorkerProfile,
} from "../shared/contracts";
import {
  formatShortModelLabel,
  type ModelChoice,
  ModelPickerPanel,
  type ThinkingChoice,
  ThinkingPickerPanel,
  useHostModels,
} from "./model-picker";
import { messages } from "./translations";

type PluginTheme = PluginSurfaceProps["theme"];

function splitSpec(spec: string): { provider: string; modelId: string } {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash >= 0) {
    return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
  }
  return { provider: trimmed, modelId: "" };
}

const FALLBACK_THINKING_OPTIONS: ThinkingChoice[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "max", label: "Max" },
];

type ModelPickerTarget =
  | { kind: "none" }
  | { kind: "commander" }
  | { kind: "profile"; profileId: string };

function WorkerProfileRow({
  profile,
  theme,
  hostId,
  compact,
  disabled,
  editing,
  matchedChoice,
  labelBySpec,
  onToggleEdit,
  onPickModel,
  onPickThinking,
  onPatch,
  onDelete,
  t,
}: {
  profile: WorkerProfile;
  theme: PluginTheme;
  hostId: string;
  compact: boolean;
  disabled: boolean;
  editing: boolean;
  matchedChoice: ModelChoice | null;
  labelBySpec: Map<string, string>;
  onToggleEdit: () => void;
  onPickModel: () => void;
  onPickThinking: () => void;
  onPatch: (patch: Partial<WorkerProfile>) => void;
  onDelete?: () => void;
  t: ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"];
}) {
  const [nameDraft, setNameDraft] = useState(profile.name);
  const [useWhenDraft, setUseWhenDraft] = useState(profile.useWhen);

  useEffect(() => {
    setNameDraft(profile.name);
  }, [profile.name]);

  useEffect(() => {
    setUseWhenDraft(profile.useWhen);
  }, [profile.useWhen]);

  const parsed = splitSpec(profile.provider);
  const displayModel = profile.provider
    ? labelBySpec.get(profile.provider) ||
      formatShortModelLabel(parsed.provider, parsed.modelId || null)
    : t("workerProfileModelUnset");

  const thinkingOptions: ThinkingChoice[] = matchedChoice?.thinkingOptions?.length
    ? matchedChoice.thinkingOptions
    : FALLBACK_THINKING_OPTIONS;

  const thinkingLabel = profile.thinkingOptionId
    ? thinkingOptions.find((o) => o.id === profile.thinkingOptionId)?.label ||
      profile.thinkingOptionId
    : t("workerProfileThinkingDefault");

  const riskItems: Array<{ value: TaskRiskLevel; label: string }> = [
    { value: "low", label: t("workerProfileRiskLow") },
    { value: "medium", label: t("workerProfileRiskMedium") },
    { value: "high", label: t("workerProfileRiskHigh") },
  ];

  const toggleRisk = (risk: TaskRiskLevel) => {
    const has = profile.riskLevels.includes(risk);
    const next = has
      ? profile.riskLevels.filter((r) => r !== risk)
      : [...profile.riskLevels, risk];
    onPatch({ riskLevels: next });
  };

  const commitDrafts = () => {
    const nextName = nameDraft.trim();
    const nextUseWhen = useWhenDraft.trim();
    const patch: Partial<WorkerProfile> = {};
    if (nextName && nextName !== profile.name) patch.name = nextName;
    if (nextUseWhen !== profile.useWhen) patch.useWhen = nextUseWhen;
    if (Object.keys(patch).length > 0) onPatch(patch);
  };

  const webInputReset =
    Platform.OS === "web"
      ? ({ outlineStyle: "none", outlineWidth: 0, boxShadow: "none" } as Record<string, unknown>)
      : null;

  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 10 }}>
      {/* Clean native Paseo SettingsRow left-right rhythm */}
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          justifyContent: "space-between",
          gap: compact ? 8 : 14,
        }}
      >
        {/* Left: Profile title + subtle assigned risk badge + 1-line description */}
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foreground,
                fontSize: 13.5,
                fontWeight: "500",
              }}
            >
              {profile.name}
            </Text>
            {profile.riskLevels.map((r) => {
              const label = riskItems.find((item) => item.value === r)?.label ?? r;
              return (
                <View
                  key={r}
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 1,
                    borderRadius: 5,
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
                    {label}
                  </Text>
                </View>
              );
            })}
          </View>
          {profile.useWhen ? (
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                lineHeight: 16,
              }}
            >
              {profile.useWhen}
            </Text>
          ) : null}
        </View>

        {/* Right: compact Model button + Thinking pill (when model set) + quiet Edit button */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            flexShrink: 0,
            flexWrap: compact ? "wrap" : "nowrap",
          }}
        >
          <Pressable
            disabled={disabled}
            onPress={() => {
              Keyboard.dismiss();
              onPickModel();
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 6.5,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              maxWidth: compact ? 220 : 210,
            })}
          >
            {parsed.provider && ProviderIcon ? (
              <ProviderIcon
                provider={parsed.provider}
                hostId={hostId}
                size={13}
                color={theme.colors.foreground}
              />
            ) : (
              <Icon name="Sparkles" size={12.5} color={theme.colors.foregroundMuted} />
            )}
            <Text
              numberOfLines={1}
              style={{
                color: profile.provider ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 12.5,
                flexShrink: 1,
              }}
            >
              {displayModel}
            </Text>
            <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>

          {profile.provider ? (
            <Pressable
              disabled={disabled}
              onPress={() => {
                Keyboard.dismiss();
                onPickThinking();
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 9,
                paddingVertical: 6.5,
                borderRadius: 9,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              })}
            >
              <Icon name="Brain" size={12.5} color={theme.colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={{
                  color: profile.thinkingOptionId
                    ? theme.colors.foreground
                    : theme.colors.foregroundMuted,
                  fontSize: 12,
                }}
              >
                {thinkingLabel}
              </Text>
              <Icon name="ChevronDown" size={11.5} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}

          <Pressable
            disabled={disabled}
            onPress={() => {
              if (editing) commitDrafts();
              onToggleEdit();
            }}
            hitSlop={4}
            style={({ pressed }) => ({
              width: 28,
              height: 28,
              borderRadius: 7,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: editing || pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon
              name={editing ? "Check" : "Pencil"}
              size={13}
              color={editing ? theme.colors.accent : theme.colors.foregroundMuted}
            />
          </Pressable>
        </View>
      </View>

      {/* Expandable inline editor — only visible when editing this profile */}
      {editing ? (
        <View
          style={{
            borderRadius: 10,
            backgroundColor: theme.colors.surface0,
            borderWidth: 1,
            borderColor: theme.colors.border,
            padding: 11,
            gap: 9,
          }}
        >
          <View
            style={{
              flexDirection: compact ? "column" : "row",
              alignItems: compact ? "stretch" : "center",
              gap: 10,
            }}
          >
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("workerProfileNameLabel")}
              </Text>
              <TextInput
                value={nameDraft}
                editable={!disabled}
                placeholder={t("workerProfileNamePlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                onChangeText={setNameDraft}
                onBlur={commitDrafts}
                style={[
                  {
                    color: theme.colors.foreground,
                    fontSize: 12.5,
                    paddingHorizontal: 9,
                    paddingVertical: 6,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                  webInputReset as never,
                ]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("workerProfileRiskLabel")}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                {riskItems.map((r) => {
                  const active = profile.riskLevels.includes(r.value);
                  return (
                    <Pressable
                      key={r.value}
                      disabled={disabled}
                      onPress={() => toggleRisk(r.value)}
                      style={({ pressed }) => ({
                        paddingHorizontal: 9,
                        paddingVertical: 5,
                        borderRadius: 7,
                        borderWidth: 1,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                        backgroundColor: active
                          ? theme.colors.surface2
                          : pressed
                            ? theme.colors.surface2
                            : theme.colors.surface1,
                      })}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontSize: 11.5,
                          fontWeight: active ? "600" : "500",
                        }}
                      >
                        {r.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </View>

          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("workerProfileUseWhenLabel")}
            </Text>
            <TextInput
              value={useWhenDraft}
              editable={!disabled}
              placeholder={t("workerProfileUseWhenPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              onChangeText={setUseWhenDraft}
              onBlur={commitDrafts}
              style={[
                {
                  color: theme.colors.foreground,
                  fontSize: 12.5,
                  paddingHorizontal: 9,
                  paddingVertical: 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
                webInputReset as never,
              ]}
            />
          </View>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: !profile.builtIn && onDelete ? "space-between" : "flex-end",
            }}
          >
            {!profile.builtIn && onDelete ? (
              <Pressable
                disabled={disabled}
                onPress={onDelete}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Icon name="Trash2" size={12.5} color={theme.colors.statusDanger} />
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                  {t("workerProfileDeleteAction")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              disabled={disabled}
              onPress={() => {
                commitDrafts();
                onToggleEdit();
              }}
              style={({ pressed }) => ({
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 7,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              })}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
                {t("workerProfileDoneAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function PersonalBotSettingsScreen({ theme, host, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const state = useSettings(personalBotSettings);
  const allHosts = useHosts();
  const onlineHosts = useMemo(
    () => allHosts.filter((h) => h.status === "online"),
    [allHosts],
  );
  const [catalogHostId, setCatalogHostId] = useState<string>(host.id);
  const activeCatalogHostId =
    onlineHosts.some((h) => h.serverId === catalogHostId) ? catalogHostId : host.id;
  const hostModels = useHostModels(activeCatalogHostId);

  const [modelPickerTarget, setModelPickerTarget] = useState<ModelPickerTarget>({ kind: "none" });
  const [thinkingPickerProfileId, setThinkingPickerProfileId] = useState<string | null>(null);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);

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

  const choiceBySpec = useMemo(() => {
    const map = new Map<string, ModelChoice>();
    for (const c of hostModels.choices) {
      map.set(c.fullSpec, c);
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
  const profiles: WorkerProfile[] =
    values.workerProfiles && values.workerProfiles.length > 0
      ? values.workerProfiles
      : DEFAULT_WORKER_PROFILES;

  const updateProfile = (profileId: string, patch: Partial<WorkerProfile>) => {
    const next = profiles.map((p) => (p.id === profileId ? { ...p, ...patch } : p));
    update({ workerProfiles: next });
  };

  const deleteProfile = (profileId: string) => {
    if (editingProfileId === profileId) setEditingProfileId(null);
    const next = profiles.filter((p) => p.id !== profileId);
    update({ workerProfiles: next });
  };

  const addCustomProfile = () => {
    const id = `custom-${Date.now().toString(36).slice(-5)}`;
    const next: WorkerProfile[] = [
      ...profiles,
      {
        id,
        name: t("workerProfileNewDefaultName"),
        provider: "",
        thinkingOptionId: "",
        riskLevels: [],
        useWhen: "",
        enabled: true,
        builtIn: false,
      },
    ];
    update({ workerProfiles: next });
    setEditingProfileId(id);
  };

  const renderCommanderModelButton = () => {
    const spec = values.provider;
    const parsed = splitSpec(spec);
    const displayLabel = spec
      ? labelBySpec.get(spec) || formatShortModelLabel(parsed.provider, parsed.modelId || null)
      : t("modelAutoFollowRecent");
    return (
      <Pressable
        disabled={state.saving}
        onPress={() => {
          Keyboard.dismiss();
          setModelPickerTarget({ kind: "commander" });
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
            hostId={activeCatalogHostId}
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

  const activeModelProfile =
    modelPickerTarget.kind === "profile"
      ? profiles.find((p) => p.id === modelPickerTarget.profileId) ?? null
      : null;

  const activeThinkingProfile = thinkingPickerProfileId
    ? profiles.find((p) => p.id === thinkingPickerProfileId) ?? null
    : null;

  const activeThinkingChoices: ThinkingChoice[] = useMemo(() => {
    if (!activeThinkingProfile) return [];
    const matched = choiceBySpec.get(activeThinkingProfile.provider);
    const base =
      matched?.thinkingOptions && matched.thinkingOptions.length > 0
        ? matched.thinkingOptions
        : FALLBACK_THINKING_OPTIONS;
    return [
      { id: "", label: t("workerProfileThinkingDefault") },
      ...base,
    ];
  }, [activeThinkingProfile, choiceBySpec, t]);

  const modalTitle =
    modelPickerTarget.kind === "commander"
      ? t("settingProviderLabel")
      : activeModelProfile
        ? `${activeModelProfile.name} · ${t("settingWorkerProviderLabel")}`
        : t("settingWorkerProviderLabel");

  const currentPickerSpec =
    modelPickerTarget.kind === "commander"
      ? values.provider
      : activeModelProfile?.provider ?? "";

  const clearPickerLabel =
    modelPickerTarget.kind === "commander"
      ? t("modelAutoFollowRecent")
      : t("workerProfileClearModel");

  return (
    <View style={{ gap: 16 }}>
      {/* 1. Commander Identity & Model (no duplicate flat worker model row) */}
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
            {renderCommanderModelButton()}
          </SettingsRow>

          <SettingsInput
            label={t("settingCustomPromptLabel")}
            hint={t("settingCustomPromptHint")}
            initialValue={values.customInstructions}
            disabled={state.saving}
            onChangeText={(customInstructions) => update({ customInstructions })}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 2. Worker Dispatch & Routing Profiles (single source of truth for worker models + permissions) */}
      <SettingsSection title={t("settingsSectionWorkerProfiles")}>
        <SettingsCard>
          {profiles.map((profile, idx) => (
            <View
              key={profile.id}
              style={
                idx > 0
                  ? { borderTopWidth: 1, borderTopColor: theme.colors.border }
                  : undefined
              }
            >
              <WorkerProfileRow
                profile={profile}
                theme={theme}
                hostId={activeCatalogHostId}
                compact={layout.compact}
                disabled={state.saving}
                editing={editingProfileId === profile.id}
                matchedChoice={choiceBySpec.get(profile.provider) ?? null}
                labelBySpec={labelBySpec}
                onToggleEdit={() =>
                  setEditingProfileId((prev) => (prev === profile.id ? null : profile.id))
                }
                onPickModel={() =>
                  setModelPickerTarget({ kind: "profile", profileId: profile.id })
                }
                onPickThinking={() => setThinkingPickerProfileId(profile.id)}
                onPatch={(patch) => updateProfile(profile.id, patch)}
                onDelete={() => deleteProfile(profile.id)}
                t={t}
              />
            </View>
          ))}

          <View
            style={{
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
              paddingHorizontal: 16,
              paddingVertical: 10,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, flex: 1, minWidth: 0 }}
            >
              {t("workerProfilesSubtitle")}
            </Text>
            <Pressable
              disabled={state.saving}
              onPress={addCustomProfile}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 9,
                paddingVertical: 5,
                borderRadius: 7,
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                flexShrink: 0,
              })}
            >
              <Icon name="Plus" size={13} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "500" }}>
                {t("workerProfileAddAction")}
              </Text>
            </Pressable>
          </View>

          <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border }}>
            <SettingsSelect<WorkerPermissionPolicy>
              label={t("settingWorkerPermLabel")}
              hint={t("settingWorkerPermHint")}
              value={values.workerPermissionMode}
              options={permissionOptions}
              disabled={state.saving}
              onValueChange={(workerPermissionMode) => update({ workerPermissionMode })}
            />
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* 3. Lifecycle & Reporting */}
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

      {/* Model Picker Modal (multi-host catalog selector) */}
      <Modal
        title={modalTitle}
        icon={<Icon name="Sparkles" size={16} color={theme.colors.accent} />}
        open={modelPickerTarget.kind !== "none"}
        onOpenChange={(open) => {
          if (!open) setModelPickerTarget({ kind: "none" });
        }}
      >
        <Modal.Content
          scrollable={false}
          style={{ flex: 1, padding: 0 }}
          contentContainerStyle={{ flex: 1, padding: 0, gap: 0 }}
        >
          {onlineHosts.length > 1 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
                flexWrap: "wrap",
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                {t("workerProfileHostCatalogLabel")}:
              </Text>
              {onlineHosts.map((h) => {
                const active = h.serverId === activeCatalogHostId;
                return (
                  <Pressable
                    key={h.serverId}
                    onPress={() => setCatalogHostId(h.serverId)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 8,
                      paddingVertical: 3.5,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active
                        ? theme.colors.surface2
                        : pressed
                          ? theme.colors.surface2
                          : "transparent",
                    })}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: 11.5,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {h.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          <ModelPickerPanel
            theme={theme}
            hostId={activeCatalogHostId}
            loading={hostModels.loading}
            choices={hostModels.choices}
            providers={hostModels.providers}
            currentSpec={currentPickerSpec}
            compact={layout.compact}
            variant="modal"
            allowClearLabel={clearPickerLabel}
            onClear={() => {
              const target = modelPickerTarget;
              setModelPickerTarget({ kind: "none" });
              if (target.kind === "commander") {
                update({ provider: "" });
              } else if (target.kind === "profile") {
                updateProfile(target.profileId, { provider: "", thinkingOptionId: "" });
              }
            }}
            onSelect={(choice) => {
              const target = modelPickerTarget;
              setModelPickerTarget({ kind: "none" });
              if (target.kind === "commander") {
                update({ provider: choice.fullSpec });
              } else if (target.kind === "profile") {
                const prev = profiles.find((p) => p.id === target.profileId);
                const validThinking =
                  prev?.thinkingOptionId &&
                  choice.thinkingOptions.some((o) => o.id === prev.thinkingOptionId)
                    ? prev.thinkingOptionId
                    : "";
                updateProfile(target.profileId, {
                  provider: choice.fullSpec,
                  thinkingOptionId: validThinking,
                });
              }
            }}
          />
        </Modal.Content>
      </Modal>

      {/* Compact Thinking Level Picker Modal */}
      <Modal
        title={
          activeThinkingProfile
            ? `${activeThinkingProfile.name} · ${t("workerProfileThinkingLabel")}`
            : t("workerProfileThinkingLabel")
        }
        icon={<Icon name="Brain" size={16} color={theme.colors.accent} />}
        open={Boolean(activeThinkingProfile)}
        onOpenChange={(open) => {
          if (!open) setThinkingPickerProfileId(null);
        }}
      >
        <Modal.Content
          scrollable={false}
          style={{ padding: 0 }}
          contentContainerStyle={{ padding: 0, gap: 0 }}
        >
          {activeThinkingProfile ? (
            <ThinkingPickerPanel
              theme={theme}
              options={activeThinkingChoices}
              currentId={activeThinkingProfile.thinkingOptionId}
              onSelect={(opt) => {
                updateProfile(activeThinkingProfile.id, { thinkingOptionId: opt.id });
                setThinkingPickerProfileId(null);
              }}
              onClose={() => setThinkingPickerProfileId(null)}
            />
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
