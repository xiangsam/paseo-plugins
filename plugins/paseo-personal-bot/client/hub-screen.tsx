import {
  type PluginScreenProps,
  useHosts,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Keyboard, Pressable, Text, View } from "react-native";
import {
  archiveBotChatRpc,
  archiveWorkspaceRpc,
  type BotChatThread,
  getHubStateRpc,
  type HubHostItem,
  type HubWorkerItem,
  type HubWorkspaceItem,
  newBotChatRpc,
  personalBotSettings,
  registerAppHostsRpc,
  sendToBotRpc,
} from "../shared/contracts";
import { BotChatView } from "./bot-chat-view";
import { MemoryTab } from "./memory-tab";
import type { ModelChoice, ThinkingChoice } from "./model-picker";
import { RoutinesTab } from "./routines-tab";
import { messages } from "./translations";
import { usePaseoTypography } from "./typography";
import { seedEmptyBotChatCache, useBotChat } from "./use-bot-chat";

type HubTab = "chat" | "today" | "routines" | "memory";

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
  botChats: BotChatThread[];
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

// Module-level warm cache so switching back into Personal Bot never flashes empty or re-scrolls from top
const hubStateCache = new Map<string, HubData>();
const selectedBotCache = new Map<string, string>();

export function PersonalBotHubScreen({
  theme,
  host,
  layout,
  navigation,
}: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const typography = usePaseoTypography(layout.compact);
  const toast = useToast();
  const appHosts = useHosts();
  const registerAppHosts = useRpc(registerAppHostsRpc);
  const fetchHub = useRpc(getHubStateRpc);
  const createNewChat = useRpc(newBotChatRpc);
  const archiveBotChat = useRpc(archiveBotChatRpc);
  const sendToBot = useRpc(sendToBotRpc);
  const archiveWorkspace = useRpc(archiveWorkspaceRpc);
  const settingsState = useSettings(personalBotSettings);

  const botName =
    settingsState.status === "ready" && settingsState.values.botName.trim()
      ? settingsState.values.botName.trim()
      : t("hubTitle");

  const [tab, setTab] = useState<HubTab>("chat");
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null);
  const [selectedHostId, setSelectedHostId] = useState<string>("all");
  const [selectedBotAgentId, setSelectedBotAgentId] = useState<string | null>(
    () => selectedBotCache.get(host.id) ?? null,
  );
  const [busy, setBusy] = useState(false);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [data, setData] = useState<HubData | null>(
    () => hubStateCache.get(host.id) ?? null,
  );

  const appHostsSig = useMemo(
    () => appHosts.map((h) => `${h.serverId}:${h.label}:${h.status}`).join("|"),
    [appHosts],
  );

  const loadHub = useCallback(async () => {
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
      const nextHub: HubData = {
        bot: res.bot,
        botChats: res.botChats,
        hosts: res.hosts,
        summary: res.summary,
        dispatchedWorkers: res.dispatchedWorkers,
        workspaces: res.workspaces,
      };
      hubStateCache.set(host.id, nextHub);
      setData(nextHub);
      setSelectedBotAgentId((prev) => {
        const chosen =
          prev && res.botChats.some((c) => c.agentId === prev)
            ? prev
            : res.bot?.agentId ?? res.botChats[0]?.agentId ?? null;
        if (chosen) selectedBotCache.set(host.id, chosen);
        return chosen;
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [appHosts, fetchHub, registerAppHosts, toast]);

  useEffect(() => {
    void loadHub();
  }, [appHostsSig, loadHub]);

  const activeBotAgentId = selectedBotAgentId ?? data?.bot?.agentId ?? null;
  const chat = useBotChat(host.id, activeBotAgentId);

  // Clear optimistic pending bubble once real timeline entries arrive
  useEffect(() => {
    if (!pendingUserText) return;
    const arrived = chat.entries.some(
      (e) =>
        e.item.type === "user_message" &&
        "text" in e.item &&
        e.item.text === pendingUserText,
    );
    if (arrived) setPendingUserText(null);
  }, [chat.entries, pendingUserText]);

  const hosts = data?.hosts ?? [];
  const multiHost = hosts.length > 1;
  const threads = data?.botChats ?? [];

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

  const openWorkerPreservingSidebar = useCallback(
    (serverId: string, agentId: string) => {
      navigation?.openAgent({ agentId, serverId });
    },
    [navigation],
  );

  const handleNewThread = useCallback(async () => {
    setBusy(true);
    setThreadsOpen(false);
    try {
      const res = await createNewChat({});
      if (!res.ok || !res.agentId) {
        toast.error(res.error ?? "Failed to create new Personal Bot thread");
        return;
      }
      seedEmptyBotChatCache(host.id, res.agentId);
      selectedBotCache.set(host.id, res.agentId);
      setSelectedBotAgentId(res.agentId);
      setTab("chat");
      await loadHub();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [createNewChat, host.id, loadHub, toast]);

  const handleDeleteThread = useCallback(
    async (agentId: string) => {
      setDeletingThreadId(agentId);
      try {
        const res = await archiveBotChat({ agentId });
        if (!res.ok) {
          toast.error(res.error ?? "Failed to delete conversation");
          return;
        }
        if (res.nextAgentId) {
          if (res.createdFresh) {
            seedEmptyBotChatCache(host.id, res.nextAgentId);
          }
          if (agentId === activeBotAgentId) {
            selectedBotCache.set(host.id, res.nextAgentId);
            setSelectedBotAgentId(res.nextAgentId);
          }
        }
        toast.show(t("threadDeletedToast"), { variant: "success" });
        await loadHub();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setDeletingThreadId(null);
      }
    },
    [activeBotAgentId, archiveBotChat, host.id, loadHub, t, toast],
  );

  const handleSelectModel = useCallback(
    async (choice: ModelChoice) => {
      setBusy(true);
      try {
        const nextThinking =
          choice.defaultThinkingOptionId ??
          choice.thinkingOptions.find((o) => o.isDefault)?.id ??
          "";
        if (settingsState.status === "ready") {
          await settingsState.save(
            {
              ...settingsState.values,
              provider: choice.fullSpec,
              thinkingOptionId: nextThinking,
            },
            settingsState.revision,
          );
        }
        const res = await createNewChat({
          provider: choice.fullSpec,
          ...(nextThinking ? { thinkingOptionId: nextThinking } : {}),
          ...(activeBotAgentId && chat.entries.length === 0
            ? { replaceEmptyAgentId: activeBotAgentId }
            : {}),
        });
        if (!res.ok || !res.agentId) {
          toast.error(res.error ?? "Failed to switch model");
          return;
        }
        seedEmptyBotChatCache(host.id, res.agentId);
        setSelectedBotAgentId(res.agentId);
        setPendingUserText(null);
        toast.show(`${t("modelSwitchedToast")}: ${choice.label}`, { variant: "success" });
        await loadHub();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [activeBotAgentId, chat.entries.length, createNewChat, loadHub, settingsState, t, toast],
  );

  const handleSelectThinking = useCallback(
    async (choice: ThinkingChoice) => {
      setBusy(true);
      try {
        const currentProvider = chat.agent?.model
          ? `${chat.agent.provider}/${chat.agent.model}`
          : settingsState.status === "ready"
            ? settingsState.values.provider
            : "";
        if (settingsState.status === "ready") {
          await settingsState.save(
            { ...settingsState.values, thinkingOptionId: choice.id },
            settingsState.revision,
          );
        }
        const res = await createNewChat({
          ...(currentProvider ? { provider: currentProvider } : {}),
          thinkingOptionId: choice.id,
          ...(activeBotAgentId && chat.entries.length === 0
            ? { replaceEmptyAgentId: activeBotAgentId }
            : {}),
        });
        if (!res.ok || !res.agentId) {
          toast.error(res.error ?? "Failed to switch reasoning effort");
          return;
        }
        seedEmptyBotChatCache(host.id, res.agentId);
        setSelectedBotAgentId(res.agentId);
        setPendingUserText(null);
        toast.show(`${t("thinkingSwitchedToast")}: ${choice.label}`, { variant: "success" });
        await loadHub();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [activeBotAgentId, chat.agent, chat.entries.length, createNewChat, loadHub, settingsState, t, toast],
  );

  const handleSendPrompt = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text) return;
      setBusy(true);
      setPendingUserText(text);
      setTab("chat");
      try {
        const res = await sendToBot({
          prompt: text,
          ...(activeBotAgentId ? { agentId: activeBotAgentId } : {}),
        });
        if (!res.ok || !res.agentId) {
          setPendingUserText(null);
          toast.error(res.error ?? "Failed to send prompt");
          return;
        }
        selectedBotCache.set(host.id, res.agentId);
        setSelectedBotAgentId(res.agentId);
        await loadHub();
        await chat.refresh();
      } catch (error) {
        setPendingUserText(null);
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [activeBotAgentId, chat, host.id, loadHub, sendToBot, toast],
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

  const dailyBriefPrompt =
    "Call personal_bot_overview and give me a crisp Markdown daily briefing grouped by host covering all active workspaces, running agents, items needing attention, and recommended next actions.";

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Slim, calm single-row top bar: horizontally scrollable tabs on left, pinned compact actions on right */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: layout.compact ? 10 : 22,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 8,
        }}
      >
        {/* Left: Horizontally scrollable segmented view tabs so narrow screens never clip */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flex: 1, minWidth: 0 }}
          contentContainerStyle={{
            flexDirection: "row",
            alignItems: "center",
            gap: layout.compact ? 2 : 4,
            paddingRight: 4,
          }}
        >
          {(
            [
              { id: "chat", label: t("tabChat") },
              { id: "today", label: t("tabToday") },
              { id: "routines", label: t("tabRoutines") },
              { id: "memory", label: t("tabMemory") },
            ] as const
          ).map((item) => {
            const active = tab === item.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setTab(item.id)}
                style={({ pressed }) => ({
                  paddingHorizontal: layout.compact ? 10 : 12,
                  paddingVertical: 5,
                  borderRadius: 8,
                  backgroundColor: active
                    ? theme.colors.surface2
                    : pressed
                      ? theme.colors.surface1
                      : "transparent",
                })}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: typography.base,
                    fontWeight: active ? "600" : "400",
                  }}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {/* Right: Pinned compact actions (never pushed off-screen!) */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {tab === "chat" && threads.length > 0 ? (
            <Pressable
              onPress={() => {
                Keyboard.dismiss();
                setThreadsOpen(true);
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 8,
                paddingVertical: 5,
                borderRadius: 8,
                backgroundColor: pressed || threadsOpen ? theme.colors.surface2 : "transparent",
              })}
            >
              <Icon name="History" size={14} color={theme.colors.foregroundMuted} />
              {threads.length > 1 ? (
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  {threads.length}
                </Text>
              ) : null}
              {threads.some(
                (th) =>
                  th.agentId !== activeBotAgentId &&
                  (th.status === "running" || th.status === "initializing"),
              ) ? (
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 999,
                    backgroundColor: theme.colors.statusSuccess,
                  }}
                />
              ) : null}
            </Pressable>
          ) : null}

          {tab === "chat" ? (
            <Pressable
              disabled={busy}
              onPress={() => void handleNewThread()}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: layout.compact ? 8 : 10,
                paddingVertical: 5,
                borderRadius: 8,
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                opacity: busy ? 0.5 : 1,
              })}
            >
              <Icon name="SquarePen" size={14} color={theme.colors.foregroundMuted} />
              {!layout.compact ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
                  {t("newChat")}
                </Text>
              ) : null}
            </Pressable>
          ) : (
            <Pressable
              onPress={() => void loadHub()}
              style={({ pressed }) => ({
                padding: 6,
                borderRadius: 8,
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
              })}
            >
              <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          )}
        </View>
      </View>

      {/* Bot conversations switcher & delete sheet */}
      <Modal
        title={t("threadsModalTitle")}
        icon={<Icon name="History" size={16} color={theme.colors.accent} />}
        open={threadsOpen}
        onOpenChange={setThreadsOpen}
      >
        <Modal.Content
          scrollable={false}
          style={{ padding: 0 }}
          contentContainerStyle={{ padding: 0, gap: 0 }}
        >
          <View style={{ paddingHorizontal: 14, paddingTop: 10, paddingBottom: 16, gap: 10 }}>
            <Pressable
              disabled={busy}
              onPress={() => void handleNewThread()}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 7,
                paddingVertical: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                opacity: busy ? 0.5 : 1,
              })}
            >
              <Icon name="SquarePen" size={14} color={theme.colors.foreground} />
              <Text style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "500" }}>
                {t("newChat")}
              </Text>
            </Pressable>

            <ScrollView
              style={{ maxHeight: 360 }}
              contentContainerStyle={{ gap: 6, paddingVertical: 2 }}
            >
              {threads.map((thread, idx) => {
                const active = thread.agentId === activeBotAgentId;
                const running = thread.status === "running" || thread.status === "initializing";
                const deleting = deletingThreadId === thread.agentId;
                const shortModel = thread.provider.includes("/")
                  ? thread.provider.split("/").pop() ?? thread.provider
                  : thread.provider;
                return (
                  <View
                    key={thread.agentId}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      overflow: "hidden",
                    }}
                  >
                    <Pressable
                      onPress={() => {
                        selectedBotCache.set(host.id, thread.agentId);
                        setSelectedBotAgentId(thread.agentId);
                        setTab("chat");
                        setThreadsOpen(false);
                      }}
                      style={({ pressed }) => ({
                        flex: 1,
                        minWidth: 0,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 10,
                        paddingHorizontal: 12,
                        paddingVertical: 11,
                        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                      })}
                    >
                      <View
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 999,
                          backgroundColor: running
                            ? theme.colors.statusSuccess
                            : active
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted,
                          opacity: running || active ? 1 : 0.4,
                        }}
                      />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text
                          style={{
                            color: theme.colors.foreground,
                            fontSize: 13.5,
                            fontWeight: active ? "600" : "500",
                          }}
                          numberOfLines={1}
                        >
                          {thread.title && thread.title !== botName
                            ? thread.title
                            : `#${idx + 1} · ${botName}`}
                        </Text>
                        <Text
                          style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}
                          numberOfLines={1}
                        >
                          {shortModel} · {formatAge(thread.updatedAt)}
                          {running ? ` · ${t("statusRunning")}` : ""}
                        </Text>
                      </View>
                    </Pressable>

                    <Pressable
                      disabled={deleting || busy}
                      onPress={() => void handleDeleteThread(thread.agentId)}
                      hitSlop={6}
                      style={({ pressed }) => ({
                        paddingHorizontal: 12,
                        paddingVertical: 14,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                        opacity: deleting ? 0.4 : 1,
                      })}
                    >
                      <Icon name="Trash2" size={14} color={theme.colors.statusDanger} />
                    </Pressable>
                  </View>
                );
              })}
            </ScrollView>

            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
              {t("deleteThreadHint")}
            </Text>
          </View>
        </Modal.Content>
      </Modal>

      {/* Tab 1: Full-height embedded chat */}
      {tab === "chat" ? (
        <BotChatView
          theme={theme}
          compact={layout.compact}
          hubLoading={data === null}
          botName={botName}
          botHostId={host.id}
          activeBotAgentId={activeBotAgentId}
          configuredProvider={
            settingsState.status === "ready" ? settingsState.values.provider : ""
          }
          configuredThinkingOptionId={
            settingsState.status === "ready" ? settingsState.values.thinkingOptionId : ""
          }
          pendingUserText={pendingUserText}
          hosts={hosts}
          dispatchedWorkers={data?.dispatchedWorkers ?? []}
          chat={chat}
          busy={busy}
          onSend={(text) => void handleSendPrompt(text)}
          onSelectModel={(choice) => void handleSelectModel(choice)}
          onSelectThinking={(choice) => void handleSelectThinking(choice)}
          onOpenWorker={openWorkerPreservingSidebar}
        />
      ) : null}

      {/* Tab 2: Today / Multi-Host Workspace Lifecycle Dashboard */}
      {tab === "today" ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            padding: layout.compact ? 14 : 24,
            alignItems: "center",
          }}
        >
          <View style={{ width: "100%", maxWidth: 740, gap: 16 }}>
            {/* Unified 4-metric bar (single clean card, no boxy tile grid) */}
            <View
              style={{
                flexDirection: "row",
                borderRadius: 12,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                paddingVertical: 12,
              }}
            >
              {[
                { label: t("kpiRunning"), value: filteredSummary.running, color: theme.colors.accent },
                { label: t("kpiAttention"), value: filteredSummary.attention, color: theme.colors.statusWarning },
                { label: t("kpiIdle"), value: filteredSummary.idle, color: theme.colors.foreground },
                { label: t("kpiStale"), value: filteredSummary.stale, color: theme.colors.statusDanger },
              ].map((kpi, idx) => (
                <View
                  key={kpi.label}
                  style={{
                    flex: 1,
                    paddingHorizontal: 14,
                    borderLeftWidth: idx > 0 ? 1 : 0,
                    borderLeftColor: theme.colors.border,
                    gap: 2,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                    {kpi.label}
                  </Text>
                  <Text style={{ color: kpi.color, fontSize: 20, fontWeight: "600" }}>
                    {kpi.value}
                  </Text>
                </View>
              ))}
            </View>

            {/* Host filter + Sweep button */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                {multiHost ? (
                  <>
                    <Pressable
                      onPress={() => setSelectedHostId("all")}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 4,
                        borderRadius: 999,
                        backgroundColor:
                          selectedHostId === "all" ? theme.colors.surface2 : "transparent",
                      }}
                    >
                      <Text
                        style={{
                          color:
                            selectedHostId === "all"
                              ? theme.colors.foreground
                              : theme.colors.foregroundMuted,
                          fontSize: 12,
                          fontWeight: selectedHostId === "all" ? "600" : "400",
                        }}
                      >
                        {t("allHostsFilter")} ({hosts.length})
                      </Text>
                    </Pressable>
                    {hosts.map((h) => {
                      const active = selectedHostId === h.serverId;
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
                            backgroundColor: active ? theme.colors.surface2 : "transparent",
                          }}
                        >
                          <View
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: 999,
                              backgroundColor:
                                h.status === "online"
                                  ? theme.colors.statusSuccess
                                  : theme.colors.foregroundMuted,
                            }}
                          />
                          <Text
                            style={{
                              color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                              fontSize: 12,
                              fontWeight: active ? "600" : "400",
                            }}
                          >
                            {h.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </>
                ) : (
                  <Text
                    style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}
                  >
                    {t("workspacesSection")} ({filteredWorkspaces.length})
                  </Text>
                )}
              </View>

              <Pressable
                disabled={busy}
                onPress={() => void handleSendPrompt(dailyBriefPrompt)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 11,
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
            </View>

            {/* Unified workspace list card with subtle row hairlines */}
            {filteredWorkspaces.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, paddingVertical: 12 }}>
                {t("noWorkspaces")}
              </Text>
            ) : (
              <View
                style={{
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  overflow: "hidden",
                }}
              >
                {filteredWorkspaces.map((ws, idx) => (
                  <View
                    key={`${ws.hostId}:${ws.id}`}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 11,
                      borderTopWidth: idx > 0 ? 1 : 0,
                      borderTopColor: theme.colors.border,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                        <View
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 999,
                            backgroundColor:
                              ws.attentionCount > 0
                                ? theme.colors.statusWarning
                                : ws.runningCount > 0
                                  ? theme.colors.accent
                                  : theme.colors.foregroundMuted,
                          }}
                        />
                        <Text
                          style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "500" }}
                          numberOfLines={1}
                        >
                          {ws.title}
                        </Text>
                        {multiHost ? (
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {ws.hostLabel}
                          </Text>
                        ) : null}
                        {ws.isStale ? (
                          <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
                            · {t("staleBadge")}
                          </Text>
                        ) : null}
                      </View>
                      <Text
                        style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, paddingLeft: 13 }}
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
                              })
                            : navigation?.openWorkspace({
                                workspaceId: ws.id,
                                serverId: ws.hostId,
                              })
                        }
                        style={({ pressed }) => ({
                          paddingHorizontal: 10,
                          paddingVertical: 5,
                          borderRadius: 8,
                          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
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
                          borderRadius: 8,
                          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                          opacity: busy ? 0.5 : 1,
                        })}
                      >
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                          {t("archiveAction")}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ))}
              </View>
            )}
          </View>
        </ScrollView>
      ) : null}

      {/* Tab 3: Scheduled Routines */}
      {tab === "routines" ? (
        <ScrollView
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            padding: layout.compact ? 14 : 24,
            alignItems: "center",
          }}
        >
          <View style={{ width: "100%", maxWidth: typography.contentMaxWidth }}>
            <RoutinesTab
              theme={theme}
              activeBotAgentId={activeBotAgentId}
              onRoutineStarted={(agentId) => {
                setSelectedBotAgentId(agentId);
                setTab("chat");
                void loadHub();
                void chat.refresh();
              }}
            />
          </View>
        </ScrollView>
      ) : null}

      {/* Tab 4: Cross-Session Persistent Memory (MEMORY.md) */}
      {tab === "memory" ? (
        <ScrollView
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            padding: layout.compact ? 14 : 24,
            alignItems: "center",
          }}
        >
          <View style={{ width: "100%", maxWidth: typography.contentMaxWidth }}>
            <MemoryTab theme={theme} />
          </View>
        </ScrollView>
      ) : null}
    </View>
  );
}
