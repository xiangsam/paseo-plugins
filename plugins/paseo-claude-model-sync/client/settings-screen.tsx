import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useSubscription,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  claudeModelSyncSettings,
  getStatusRpc,
  syncNowRpc,
  watchModelsSub,
  type ClaudeModelSyncSettings,
  type SyncMode,
  type SyncStatus,
} from "../shared/contracts";
import { messages } from "./translations";

export function ClaudeModelSyncSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const state = useSettings(claudeModelSyncSettings);
  const getStatus = useRpc(getStatusRpc);
  const syncNow = useRpc(syncNowRpc);

  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [syncing, setSyncing] = useState(false);

  useSubscription(watchModelsSub, {}, (next) => {
    setStatus(next);
  });

  useEffect(() => {
    void getStatus({}).then(setStatus).catch(() => undefined);
  }, [getStatus]);

  const update = useCallback(
    (patch: Partial<ClaudeModelSyncSettings>) => {
      if (state.status !== "ready") return;
      void state.save({ ...state.values, ...patch }, state.revision);
    },
    [state],
  );

  const handleSyncNow = useCallback(async () => {
    setSyncing(true);
    try {
      const next = await syncNow({ force: true });
      setStatus(next);
      if (next.state === "synced") {
        toast.show(`${t("toastSynced")} (${next.modelCount})`, { variant: "success" });
      } else if (next.state === "error") {
        toast.error(next.error ?? t("statusError"));
      } else {
        toast.show(next.message ?? t("toastSkipped"));
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncing(false);
    }
  }, [syncNow, t, toast]);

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
  const badgeColor =
    status?.state === "synced"
      ? theme.colors.statusSuccess
      : status?.state === "error"
        ? theme.colors.statusDanger
        : status?.state === "skipped"
          ? theme.colors.statusWarning
          : theme.colors.foregroundMuted;

  const badgeText =
    status?.state === "synced"
      ? t("statusSynced")
      : status?.state === "error"
        ? t("statusError")
        : status?.state === "skipped"
          ? t("statusSkipped")
          : status?.state === "disabled"
            ? t("statusDisabled")
            : t("statusIdle");

  const modes: Array<{ id: SyncMode; label: string }> = [
    { id: "auto", label: t("modeAuto") },
    { id: "replace", label: t("modeReplace") },
    { id: "append", label: t("modeAppend") },
  ];

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title={t("sectionStatus")}>
        <SettingsCard>
          <View
            style={{
              padding: 14,
              gap: 10,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
                <View
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 999,
                    backgroundColor: badgeColor,
                  }}
                />
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: 13.5,
                    fontWeight: "600",
                  }}
                >
                  {badgeText}
                  {status && status.modelCount > 0
                    ? ` · ${status.modelCount} ${t("modelsCountLabel")}`
                    : ""}
                </Text>
              </View>

              <Pressable
                disabled={syncing}
                onPress={() => void handleSyncNow()}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 999,
                  backgroundColor: theme.colors.accent,
                  opacity: syncing ? 0.55 : pressed ? 0.85 : 1,
                })}
              >
                <Icon name="RefreshCw" size={12} color={theme.colors.accentForeground} />
                <Text
                  style={{
                    color: theme.colors.accentForeground,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  {syncing ? t("syncingButton") : t("syncNowButton")}
                </Text>
              </Pressable>
            </View>

            {status?.settingsPath ? (
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 12,
                }}
                numberOfLines={1}
              >
                {status.settingsPath}
                {status.modeUsed !== "none"
                  ? ` · ${status.modeUsed === "replace" ? t("modeReplaceBadge") : t("modeAppendBadge")}`
                  : ""}
              </Text>
            ) : null}

            {status?.error ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                {status.error}
              </Text>
            ) : status?.message ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {status.message}
              </Text>
            ) : null}
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("sectionOptions")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("enabledLabel")}
            hint={t("enabledHint")}
            value={values.enabled}
            disabled={state.saving}
            onValueChange={(enabled) => update({ enabled })}
          />

          <SettingsRow label={t("modeLabel")} hint={t("modeHint")}>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {modes.map((m) => {
                const active = values.mode === m.id;
                return (
                  <Pressable
                    key={m.id}
                    disabled={state.saving}
                    onPress={() => update({ mode: m.id })}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {m.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </SettingsRow>

          <SettingsSwitch
            label={t("capsLabel")}
            hint={t("capsHint")}
            value={values.parseCapabilities}
            disabled={state.saving}
            onValueChange={(parseCapabilities) => update({ parseCapabilities })}
          />

          <SettingsSwitch
            label={t("aliasesLabel")}
            hint={t("aliasesHint")}
            value={values.includeAliases}
            disabled={state.saving}
            onValueChange={(includeAliases) => update({ includeAliases })}
          />

          <SettingsSwitch
            label={t("autoRefreshLabel")}
            hint={t("autoRefreshHint")}
            value={values.autoRefresh}
            disabled={state.saving}
            onValueChange={(autoRefresh) => update({ autoRefresh })}
          />

          <SettingsInput
            label={t("pathLabel")}
            hint={t("pathHint")}
            initialValue={values.settingsPath}
            placeholder="~/.claude/settings.json"
            disabled={state.saving}
            onChangeText={(settingsPath) => update({ settingsPath })}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
