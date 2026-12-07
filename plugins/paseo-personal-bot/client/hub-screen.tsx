import {
  type PluginScreenProps,
  useHosts,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  archiveWorkspaceRpc,
  ensureBotRpc,
  getHubStateRpc,
  type HubHostItem,
  type HubWorkerItem,
  type HubWorkspaceItem,
  personalBotSettings,
  registerAppHostsRpc,
  sendToBotRpc,
} from "../shared/contracts";
import { formatStatusLabel, resolveStatusColor } from "./dispatch-card";
import { messages } from "./translations";

type HubTab = "chat" | "today" | "routines";

interface HubData {
  bot: {
    hostId: string;
    hostLabel: string;
    workspaceId: string;
    agentId: string;
    status: string;
    provider: string;
    title: string;
  } | null;
  hosts: HubHostItem[];
  summary: {
    running: number;
    attention: number;
    idle: number;
    stale: number;
    totalWorkspaces: number;
    totalAgents: number;
    onlineHosts: number;
  };
  dispatchedWorkers: HubWorkerItem[];
  workspaces: HubWorkspaceItem[];
}

function formatAge(iso: string | null): string {
  if (!iso) return "—";
  const diffMin = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  if (diffMin < 1) return "now";
  if (diffMin < 60) return `${diffMin}m`;
  const hours = Math.floor(diffMin / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function PersonalBotHubScreen({
  theme,
  host,
  layout,
  navigation,
}: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const appHosts = useHosts();
  const registerAppHosts = useRpc(registerAppHostsRpc);
  const fetchHub = useRpc(getHubStateRpc);
  const ensureBot = useRpc(ensureBotRpc);
  const sendToBot = useRpc(sendToBotRpc);
  const archiveWorkspace = useRpc(archiveWorkspaceRpc);
  const settingsState = useSettings(personalBotSettings);

  const botName =
    settingsState.status === "ready" && settingsState.values.botName.trim()
      ? settingsState.values.botName.trim()
      : t("hubTitle");

  const [tab, setTab] = useState<HubTab>("chat");
  const [selectedHostId, setSelectedHostId] = useState<string>("all");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [composerFocused, setComposerFocused] = useState(false);
  const [data, setData] = useState<HubData | null>(null);

  const appHostsSig = useMemo(
    () => appHosts.map((h) => `${h.serverId}:${h.label}:${h.status}`).join("|"),
    [appHosts],
  );

  const loadHub = useCallback(async () => {
    setLoading(true);
    try {
      if (appHosts.length > 0) {
        await registerAppHosts({
          hosts: appHosts.map((h) => ({
            serverId: h.serverId,
            label: h.label,
            status: h.status,
          })),
        }).catch(() => undefined);
      }
      const res = await fetchHub({});
      setData({
        bot: res.bot,
        hosts: res.hosts,
        summary: res.summary,
        dispatchedWorkers: res.dispatchedWorkers,
        workspaces: res.workspaces,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [appHosts, fetchHub, registerAppHosts, toast]);

  useEffect(() => {
    void loadHub();
  }, [appHostsSig, loadHub]);

  const hosts = data?.hosts ?? [];
  const multiHost = hosts.length > 1;

  const filteredWorkers = useMemo(() => {
    const list = data?.dispatchedWorkers ?? [];
    if (selectedHostId === "all") return list;
    return list.filter((w) => w.hostId === selectedHostId);
  }, [data?.dispatchedWorkers, selectedHostId]);

  const filteredWorkspaces = useMemo(() => {
    const list = data?.workspaces ?? [];
    if (selectedHostId === "all") return list;
    return list.filter((ws) => ws.hostId === selectedHostId);
  }, [data?.workspaces, selectedHostId]);

  const filteredSummary = useMemo(() => {
    if (selectedHostId === "all") {
      return (
        data?.summary ?? {
          running: 0,
          attention: 0,
          idle: 0,
          stale: 0,
          totalWorkspaces: 0,
          totalAgents: 0,
          onlineHosts: 0,
        }
      );
    }
    let running = 0;
    let attention = 0;
    let stale = 0;
    let totalAgents = 0;
    for (const ws of filteredWorkspaces) {
      running += ws.runningCount;
      attention += ws.attentionCount;
      if (ws.isStale) stale++;
      totalAgents += ws.agentCount;
    }
    return {
      running,
      attention,
      idle: Math.max(0, totalAgents - running - attention),
      stale,
      totalWorkspaces: filteredWorkspaces.length,
      totalAgents,
      onlineHosts: hosts.filter((h) => h.serverId === selectedHostId && h.status === "online")
        .length,
    };
  }, [data?.summary, filteredWorkspaces, hosts, selectedHostId]);

  const handleOpenBotChat = useCallback(async () => {
    setBusy(true);
    try {
      const res = await ensureBot({});
      if (!res.ok || !res.agentId) {
        toast.error(res.error ?? "Failed to initialize Personal Bot");
        return;
      }
      navigation?.openAgent({
        agentId: res.agentId,
        serverId: host.id,
        focusHost: true,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [ensureBot, host.id, navigation, toast]);

  const handleSendPrompt = useCallback(
    async (textOverride?: string) => {
      const text = (textOverride ?? prompt).trim();
      if (!text) return;
      setBusy(true);
      try {
        const res = await sendToBot({ prompt: text });
        if (!res.ok || !res.agentId) {
          toast.error(res.error ?? "Failed to send prompt");
          return;
        }
        if (!textOverride) setPrompt("");
        toast.show(t("sentToast"), { variant: "success" });
        navigation?.openAgent({
          agentId: res.agentId,
          serverId: host.id,
          focusHost: true,
        });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [host.id, navigation, prompt, sendToBot, t, toast],
  );

  const handleArchiveWorkspace = useCallback(
    async (hostId: string, workspaceId: string) => {
      setBusy(true);
      try {
        const res = await archiveWorkspace({ hostId, workspaceId });
        if (!res.ok) {
          toast.error(res.error ?? "Failed to archive workspace");
          return;
        }
        toast.show(t("archivedToast"), { variant: "success" });
        await loadHub();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [archiveWorkspace, loadHub, t, toast],
  );

  const routines = [
    {
      id: "daily-brief",
      icon: "Sun",
      title: t("routineDailyBriefTitle"),
      desc: t("routineDailyBriefDesc"),
      prompt:
        "Call personal_bot_overview and give me a crisp daily briefing grouped by host (local + remote) covering all active workspaces, running agents, items needing attention, and recommended next actions.",
    },
    {
      id: "stale-cleanup",
      icon: "Trash2",
      title: t("routineStaleCleanupTitle"),
      desc: t("routineStaleCleanupDesc"),
      prompt:
        "Call personal_bot_overview, inspect all stale/idle workspaces across all hosts, and present a clear list grouped by host of workspaces safe to archive (ask for my confirmation before archiving).",
    },
    {
      id: "monitor-workers",
      icon: "Activity",
      title: t("routineMonitorTitle"),
      desc: t("routineMonitorDesc"),
      prompt:
        "Call personal_bot_overview and inspect every running or recently dispatched worker across all hosts using personal_bot_inspect_worker, then summarize each worker's progress.",
    },
  ] as const;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        alignItems: "center",
      }}
    >
      <View style={{ width: "100%", maxWidth: 760, gap: 18 }}>
        {/* Centered commander header & segmented switcher */}
        <View style={{ alignItems: "center", gap: 12, paddingTop: 4 }}>
          <View
            style={{
              width: 44,
              height: 44,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="Sparkles" size={20} color={theme.colors.accent} />
          </View>

          <View style={{ alignItems: "center", gap: 4 }}>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 20,
                fontWeight: "600",
              }}
            >
              {botName}
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12.5,
                textAlign: "center",
              }}
            >
              {data?.bot ? t("botReadyHint") : t("botNotReadyHint")}
            </Text>
          </View>

          {/* Segmented tabs: 对话 / 今日 / 例行任务 */}
          <View
            style={{
              flexDirection: "row",
              padding: 3,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              gap: 4,
            }}
          >
            {(
              [
                { id: "chat", label: t("tabChat") },
                { id: "today", label: t("tabToday") },
                { id: "routines", label: t("tabRoutines") },
              ] as const
            ).map((item) => {
              const active = tab === item.id;
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => setTab(item.id)}
                  style={{
                    paddingHorizontal: 16,
                    paddingVertical: 6,
                    borderRadius: 999,
                    backgroundColor: active ? theme.colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 13,
                      fontWeight: active ? "600" : "400",
                    }}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Multi-host filter bar */}
          {multiHost && tab !== "routines" ? (
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "center",
                gap: 6,
              }}
            >
              <Pressable
                onPress={() => setSelectedHostId("all")}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor:
                    selectedHostId === "all" ? theme.colors.accent : theme.colors.border,
                  backgroundColor:
                    selectedHostId === "all" ? theme.colors.surface2 : theme.colors.surface1,
                }}
              >
                <Text
                  style={{
                    color:
                      selectedHostId === "all"
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted,
                    fontSize: 11.5,
                    fontWeight: selectedHostId === "all" ? "600" : "400",
                  }}
                >
                  {t("allHostsFilter")} ({hosts.length})
                </Text>
              </Pressable>
              {hosts.map((h) => {
                const active = selectedHostId === h.serverId;
                const online = h.status === "online";
                return (
                  <Pressable
                    key={h.serverId}
                    onPress={() => setSelectedHostId(h.serverId)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      opacity: online ? 1 : 0.6,
                    }}
                  >
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 999,
                        backgroundColor: online
                          ? theme.colors.statusSuccess
                          : theme.colors.foregroundMuted,
                      }}
                    />
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: 11.5,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {h.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>

        {/* Tab 1: 对话 / Bot Commander */}
        {tab === "chat" ? (
          <View style={{ gap: 16 }}>
            {/* Quick Dispatch Box */}
            <View
              testID="personal-bot-composer-card"
              {...(Platform.OS === "web"
                ? ({
                    dataSet: {
                      opComposerCard: "1",
                      ...(composerFocused ? { opComposerFocused: "1" } : {}),
                    },
                  } as Record<string, unknown>)
                : {})}
              style={{
                borderRadius: 14,
                borderWidth: 1,
                borderColor: composerFocused ? theme.colors.accent : theme.colors.border,
                backgroundColor: theme.colors.surface1,
                padding: 14,
                gap: 10,
              }}
            >
              <TextInput
                value={prompt}
                onChangeText={setPrompt}
                onFocus={() => setComposerFocused(true)}
                onBlur={() => setComposerFocused(false)}
                placeholder={t("quickDispatchPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                {...(Platform.OS === "web"
                  ? ({
                      dataSet: { composerInput: "1" },
                    } as Record<string, unknown>)
                  : {})}
                style={[
                  {
                    minHeight: 68,
                    color: theme.colors.foreground,
                    fontSize: 14,
                    borderWidth: 0,
                    backgroundColor: "transparent",
                  },
                  Platform.OS === "web"
                    ? ({ outlineStyle: "none", outlineWidth: 0, boxShadow: "none" } as Record<string, unknown>)
                    : null,
                ]}
              />
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Pressable
                  disabled={busy}
                  onPress={() => void handleOpenBotChat()}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 12,
                    paddingVertical: 7,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                    opacity: busy ? 0.55 : 1,
                  })}
                >
                  <Icon name="MessageSquare" size={13} color={theme.colors.foreground} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500" }}>
                    {data?.bot ? t("openFullChat") : t("initBot")}
                  </Text>
                </Pressable>

                <Pressable
                  disabled={busy || prompt.trim().length === 0}
                  onPress={() => void handleSendPrompt()}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 14,
                    paddingVertical: 7,
                    borderRadius: 999,
                    backgroundColor: theme.colors.accent,
                    opacity: busy || prompt.trim().length === 0 ? 0.45 : pressed ? 0.85 : 1,
                  })}
                >
                  <Icon name="ArrowUp" size={13} color={theme.colors.accentForeground} />
                  <Text
                    style={{
                      color: theme.colors.accentForeground,
                      fontSize: 12.5,
                      fontWeight: "600",
                    }}
                  >
                    {t("send")}
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* Dispatched Worker Cards */}
            <View style={{ gap: 10 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  {t("dispatchedSection")}
                </Text>
                <Pressable onPress={() => void loadHub()} style={{ padding: 4 }}>
                  <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>

              {!loading && filteredWorkers.length === 0 ? (
                <View
                  style={{
                    padding: 18,
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 13,
                      lineHeight: 20,
                    }}
                  >
                    {t("noDispatchedWorkers")}
                  </Text>
                </View>
              ) : (
                filteredWorkers.map((worker) => {
                  const statusColor = resolveStatusColor(worker.status, theme.colors);
                  return (
                    <Pressable
                      key={`${worker.hostId}:${worker.agentId}`}
                      onPress={() =>
                        navigation?.openAgent({
                          agentId: worker.agentId,
                          serverId: worker.hostId,
                          focusHost: true,
                        })
                      }
                      style={({ pressed }) => ({
                        borderRadius: 12,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                        padding: 12,
                        gap: 10,
                      })}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Icon name="Sparkles" size={13} color={theme.colors.accent} />
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                            {t("cardHeader")}
                          </Text>
                          {multiHost ? (
                            <View
                              style={{
                                paddingHorizontal: 6,
                                paddingVertical: 1,
                                borderRadius: 999,
                                backgroundColor: theme.colors.surface2,
                              }}
                            >
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
                                {worker.hostLabel}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {formatAge(worker.updatedAt)}
                          </Text>
                          <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
                        </View>
                      </View>

                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 14,
                          fontWeight: "600",
                        }}
                        numberOfLines={1}
                      >
                        {worker.taskTitle}
                      </Text>

                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <View
                          style={{
                            flex: 1,
                            borderRadius: 8,
                            backgroundColor: theme.colors.surface2,
                            paddingHorizontal: 10,
                            paddingVertical: 7,
                            gap: 2,
                          }}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {t("workspaceLabel")}
                          </Text>
                          <Text
                            style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}
                            numberOfLines={1}
                          >
                            {worker.workspaceName}
                          </Text>
                        </View>
                        <View
                          style={{
                            flex: 1,
                            borderRadius: 8,
                            backgroundColor: theme.colors.surface2,
                            paddingHorizontal: 10,
                            paddingVertical: 7,
                            gap: 2,
                          }}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {t("statusLabel")}
                          </Text>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <View
                              style={{
                                width: 7,
                                height: 7,
                                borderRadius: 999,
                                backgroundColor: statusColor,
                              }}
                            />
                            <Text
                              style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}
                              numberOfLines={1}
                            >
                              {formatStatusLabel(worker.status, t)}
                            </Text>
                          </View>
                        </View>
                      </View>
                    </Pressable>
                  );
                })
              )}
            </View>
          </View>
        ) : null}

        {/* Tab 2: 今日 / Workspace Lifecycle Dashboard */}
        {tab === "today" ? (
          <View style={{ gap: 14 }}>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {[
                { label: t("kpiRunning"), value: filteredSummary.running, color: theme.colors.accent },
                { label: t("kpiAttention"), value: filteredSummary.attention, color: theme.colors.statusWarning },
                { label: t("kpiIdle"), value: filteredSummary.idle, color: theme.colors.foregroundMuted },
                { label: t("kpiStale"), value: filteredSummary.stale, color: theme.colors.statusDanger },
              ].map((kpi) => (
                <View
                  key={kpi.label}
                  style={{
                    flex: 1,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    padding: 10,
                    gap: 4,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {kpi.label}
                  </Text>
                  <Text style={{ color: kpi.color, fontSize: 18, fontWeight: "600" }}>
                    {kpi.value}
                  </Text>
                </View>
              ))}
            </View>

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                {t("workspacesSection")} ({filteredWorkspaces.length})
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Pressable
                  disabled={busy}
                  onPress={() => void handleSendPrompt(routines[0].prompt)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                  })}
                >
                  <Icon name="Sparkles" size={12} color={theme.colors.accent} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    {t("sweepButton")}
                  </Text>
                </Pressable>
                <Pressable onPress={() => void loadHub()} style={{ padding: 4 }}>
                  <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
            </View>

            {filteredWorkspaces.length === 0 ? (
              <View
                style={{
                  padding: 18,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                  {t("noWorkspaces")}
                </Text>
              </View>
            ) : (
              filteredWorkspaces.map((ws) => (
                <View
                  key={`${ws.hostId}:${ws.id}`}
                  style={{
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    padding: 12,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <Text
                        style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }}
                        numberOfLines={1}
                      >
                        {ws.title}
                      </Text>
                      {multiHost ? (
                        <View
                          style={{
                            paddingHorizontal: 6,
                            paddingVertical: 1.5,
                            borderRadius: 999,
                            backgroundColor: theme.colors.surface2,
                          }}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
                            {ws.hostLabel}
                          </Text>
                        </View>
                      ) : null}
                      {ws.isStale ? (
                        <View
                          style={{
                            paddingHorizontal: 6,
                            paddingVertical: 1.5,
                            borderRadius: 999,
                            backgroundColor: theme.colors.surface2,
                          }}
                        >
                          <Text style={{ color: theme.colors.statusWarning, fontSize: 10.5 }}>
                            {t("staleBadge")}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text
                      style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}
                      numberOfLines={1}
                    >
                      {ws.projectName} · {ws.agentCount} {t("agentsCount")} · {formatAge(ws.lastActivityAt)}
                    </Text>
                  </View>

                  <View style={{ flexDirection: "row", gap: 6 }}>
                    <Pressable
                      onPress={() =>
                        ws.primaryAgentId
                          ? navigation?.openAgent({
                              agentId: ws.primaryAgentId,
                              serverId: ws.hostId,
                              focusHost: true,
                            })
                          : navigation?.openWorkspace({
                              workspaceId: ws.id,
                              serverId: ws.hostId,
                              focusHost: true,
                            })
                      }
                      style={({ pressed }) => ({
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      })}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                        {t("openAction")}
                      </Text>
                    </Pressable>
                    <Pressable
                      disabled={busy}
                      onPress={() => void handleArchiveWorkspace(ws.hostId, ws.id)}
                      style={({ pressed }) => ({
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                        opacity: busy ? 0.5 : 1,
                      })}
                    >
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {t("archiveAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ))
            )}
          </View>
        ) : null}

        {/* Tab 3: 例行任务 / Routines */}
        {tab === "routines" ? (
          <View style={{ gap: 12 }}>
            <View style={{ gap: 2 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                {t("routinesTitle")}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
                {t("routinesSubtitle")}
              </Text>
            </View>

            {routines.map((routine) => (
              <View
                key={routine.id}
                style={{
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  padding: 14,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                    <Icon name={routine.icon} size={14} color={theme.colors.accent} />
                    <Text style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }}>
                      {routine.title}
                    </Text>
                  </View>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
                    {routine.desc}
                  </Text>
                </View>
                <Pressable
                  disabled={busy}
                  onPress={() => void handleSendPrompt(routine.prompt)}
                  style={({ pressed }) => ({
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 999,
                    backgroundColor: theme.colors.accent,
                    opacity: busy ? 0.5 : pressed ? 0.85 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: theme.colors.accentForeground,
                      fontSize: 12,
                      fontWeight: "600",
                    }}
                  >
                    {t("runNow")}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}
