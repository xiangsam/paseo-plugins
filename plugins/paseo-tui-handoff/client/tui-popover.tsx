import {
  type PluginButtonContentProps,
  useRpc,
  useSettings,
  useTranslation,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  ProviderIcon,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AgentTuiInfo,
  DEFAULT_TUI_HANDOFF_SETTINGS,
  handoffToTuiRpc,
  inspectWorkspaceAgentsRpc,
  syncAgentFromTuiRpc,
  tuiHandoffSettings,
  type TuiTarget,
} from "../shared/contracts";
import { setTerminalHandoff } from "./handoff-state";
import { messages } from "./translations";

interface InspectState {
  loading: boolean;
  error: string | null;
  hasRex: boolean;
  hasHerdr: boolean;
  agents: AgentTuiInfo[];
}

export function TuiHandoffPopover({
  workspaceId,
  theme,
  host,
  close,
}: PluginButtonContentProps) {
  const { t } = useTranslation(messages);
  const inspectAgents = useRpc(inspectWorkspaceAgentsRpc);
  const handoffToTui = useRpc(handoffToTuiRpc);
  const syncFromTui = useRpc(syncAgentFromTuiRpc);
  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const settingsState = useSettings(tuiHandoffSettings);
  const settings =
    settingsState.status === "ready"
      ? settingsState.values
      : DEFAULT_TUI_HANDOFF_SETTINGS;

  const [state, setState] = useState<InspectState>({
    loading: true,
    error: null,
    hasRex: false,
    hasHerdr: false,
    agents: [],
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const activeAgentId = useMemo(() => {
    try {
      const layoutState = workspaceLayout.get();
      if (!layoutState.focusedTabId) return null;
      const focused = layoutState.tabs.find((tab) => tab.id === layoutState.focusedTabId);
      if (focused?.panelId === "paseo/agent" && typeof focused.params.agentId === "string") {
        return focused.params.agentId;
      }
    } catch {
      // Workspace layout not yet ready
    }
    return null;
  }, [workspaceLayout]);

  const loadAgents = useCallback(async () => {
    setState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const result = await inspectAgents({ workspaceId });
      setState({
        loading: false,
        error: null,
        hasRex: result.hasRex,
        hasHerdr: result.hasHerdr,
        agents: result.agents,
      });
    } catch (error) {
      setState((prev) => ({
        ...prev,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [inspectAgents, workspaceId]);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  const sortedAgents = useMemo(() => {
    if (!activeAgentId) return state.agents;
    return [...state.agents].sort((a, b) => {
      if (a.id === activeAgentId) return -1;
      if (b.id === activeAgentId) return 1;
      return 0;
    });
  }, [activeAgentId, state.agents]);

  const handleLaunch = useCallback(
    async (agent: AgentTuiInfo, target: TuiTarget) => {
      const key = `${agent.id}:${target}`;
      setBusyKey(key);
      try {
        const res = await handoffToTui({
          workspaceId,
          agentId: agent.id,
          target,
        });
        if (!res.ok) {
          toast.error(`${t("handoffFailedPrefix")}: ${res.error ?? "unknown error"}`);
          return;
        }
        if (res.target === "paseo" && res.terminalId) {
          setTerminalHandoff(res.terminalId, agent.id);
          const layoutState = workspaceLayout.get();
          const existingAgentTab = layoutState.tabs.find(
            (tab) => tab.panelId === "paseo/agent" && tab.params.agentId === agent.id,
          );
          const placement =
            settings.paseoPlacement === "beside"
              ? ({ type: "beside" } as const)
              : existingAgentTab?.paneId
                ? ({ type: "pane", paneId: existingAgentTab.paneId } as const)
                : ({ type: "focused" } as const);
          workspaceLayout.open(
            { panelId: "paseo/terminal", params: { terminalId: res.terminalId } },
            { placement },
          );
          if (settings.paseoPlacement !== "beside" && existingAgentTab) {
            workspaceLayout.close(existingAgentTab.id);
          }
        }
        if (res.message) {
          toast.show(res.message, { variant: "success" });
        }
        close();
      } catch (error) {
        toast.error(
          `${t("handoffFailedPrefix")}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        setBusyKey(null);
      }
    },
    [close, handoffToTui, settings.paseoPlacement, t, toast, workspaceId, workspaceLayout],
  );

  const handleSyncBack = useCallback(
    async (agent: AgentTuiInfo) => {
      const key = `${agent.id}:sync`;
      setBusyKey(key);
      try {
        const res = await syncFromTui({ agentId: agent.id });
        if (!res.ok) {
          toast.error(`${t("syncFailedPrefix")}: ${res.error ?? "unknown error"}`);
          return;
        }
        toast.show(t("syncedToast"), { variant: "success" });
        close();
      } catch (error) {
        toast.error(
          `${t("syncFailedPrefix")}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        setBusyKey(null);
      }
    },
    [close, syncFromTui, t, toast],
  );

  const handleCopy = useCallback(
    async (commandLine: string) => {
      try {
        await copyText(commandLine);
        toast.show(t("copiedToast"), { variant: "success" });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    },
    [t, toast],
  );

  return (
    <View style={{ width: 344, maxHeight: 440, padding: 12, gap: 10 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 14,
              fontWeight: "600",
            }}
          >
            {t("popoverTitle")}
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12,
            }}
            numberOfLines={2}
          >
            {t("popoverSubtitle")}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("refresh")}
          onPress={() => void loadAgents()}
          style={({ pressed }) => ({
            padding: 6,
            borderRadius: 8,
            backgroundColor: pressed ? theme.colors.surface2 : "transparent",
          })}
        >
          <Icon name="RefreshCw" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      {state.loading ? (
        <View style={{ paddingVertical: 18, alignItems: "center" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("loadingAgents")}
          </Text>
        </View>
      ) : state.error ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
            {state.error}
          </Text>
        </View>
      ) : sortedAgents.length === 0 ? (
        <View style={{ paddingVertical: 18, alignItems: "center" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("emptyAgents")}
          </Text>
        </View>
      ) : (
        <ScrollView style={{ maxHeight: 350 }} contentContainerStyle={{ gap: 8 }}>
          {sortedAgents.map((agent) => {
            const isActive = agent.id === activeAgentId;
            const isBusy = busyKey !== null && busyKey.startsWith(`${agent.id}:`);
            const primaryTarget: TuiTarget =
              settings.defaultTarget === "rex" && state.hasRex
                ? "rex"
                : settings.defaultTarget === "herdr" && state.hasHerdr
                  ? "herdr"
                  : "paseo";

            const primaryLabel =
              primaryTarget === "rex"
                ? t("openInRex")
                : primaryTarget === "herdr"
                  ? t("openInHerdr")
                  : t("openInPaseo");

            return (
              <View
                key={agent.id}
                style={{
                  padding: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: isActive ? theme.colors.accent : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  gap: 8,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <ProviderIcon provider={agent.providerFamily} hostId={host.id} size={15} />
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      color: theme.colors.foreground,
                      fontSize: 13,
                      fontWeight: "500",
                    }}
                    numberOfLines={1}
                  >
                    {agent.title}
                  </Text>
                  {isActive ? (
                    <View
                      style={{
                        paddingHorizontal: 6,
                        paddingVertical: 2,
                        borderRadius: 999,
                        backgroundColor: theme.colors.surface2,
                      }}
                    >
                      <Text
                        style={{
                          color: theme.colors.accent,
                          fontSize: 10,
                          fontWeight: "600",
                        }}
                      >
                        {t("activeBadge")}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 11,
                  }}
                  numberOfLines={1}
                >
                  {agent.commandLine
                    ? agent.commandLine
                    : agent.unsupportedReason === "no-session-id"
                      ? t("noSessionYet")
                      : t("unsupportedProvider")}
                </Text>

                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {agent.supported ? (
                    <Pressable
                      disabled={isBusy}
                      accessibilityRole="button"
                      onPress={() => void handleLaunch(agent, primaryTarget)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 999,
                        backgroundColor: theme.colors.accent,
                        opacity: isBusy ? 0.55 : pressed ? 0.85 : 1,
                      })}
                    >
                      <Icon name="Terminal" size={12} color={theme.colors.accentForeground} />
                      <Text
                        style={{
                          color: theme.colors.accentForeground,
                          fontSize: 12,
                          fontWeight: "600",
                        }}
                      >
                        {primaryLabel}
                      </Text>
                    </Pressable>
                  ) : null}

                  {agent.supported && primaryTarget !== "paseo" ? (
                    <Pressable
                      disabled={isBusy}
                      accessibilityRole="button"
                      onPress={() => void handleLaunch(agent, "paseo")}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 9,
                        paddingVertical: 5,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                        opacity: isBusy ? 0.55 : 1,
                      })}
                    >
                      <Icon name="Terminal" size={12} color={theme.colors.foreground} />
                      <Text style={{ color: theme.colors.foreground, fontSize: 11.5 }}>
                        {t("openInPaseo")}
                      </Text>
                    </Pressable>
                  ) : null}

                  {agent.supported && state.hasRex && primaryTarget !== "rex" ? (
                    <Pressable
                      disabled={isBusy}
                      accessibilityRole="button"
                      onPress={() => void handleLaunch(agent, "rex")}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 9,
                        paddingVertical: 5,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                        opacity: isBusy ? 0.55 : 1,
                      })}
                    >
                      <Icon name="ExternalLink" size={11} color={theme.colors.foreground} />
                      <Text style={{ color: theme.colors.foreground, fontSize: 11.5 }}>
                        {t("openInRex")}
                      </Text>
                    </Pressable>
                  ) : null}

                  {agent.supported && state.hasHerdr && primaryTarget !== "herdr" ? (
                    <Pressable
                      disabled={isBusy}
                      accessibilityRole="button"
                      onPress={() => void handleLaunch(agent, "herdr")}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 9,
                        paddingVertical: 5,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                        opacity: isBusy ? 0.55 : 1,
                      })}
                    >
                      <Icon name="ExternalLink" size={11} color={theme.colors.foreground} />
                      <Text style={{ color: theme.colors.foreground, fontSize: 11.5 }}>
                        {t("openInHerdr")}
                      </Text>
                    </Pressable>
                  ) : null}

                  <Pressable
                    disabled={isBusy}
                    accessibilityRole="button"
                    onPress={() => void handleSyncBack(agent)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 9,
                      paddingVertical: 5,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      opacity: isBusy ? 0.55 : 1,
                    })}
                  >
                    <Icon name="RefreshCw" size={11} color={theme.colors.foregroundMuted} />
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                      {t("syncBack")}
                    </Text>
                  </Pressable>

                  {agent.commandLine ? (
                    <Pressable
                      disabled={isBusy}
                      accessibilityRole="button"
                      onPress={() => void handleCopy(agent.commandLine!)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 8,
                        paddingVertical: 5,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      })}
                    >
                      <Icon name="Copy" size={11} color={theme.colors.foregroundMuted} />
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                        {t("copyCmd")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}
