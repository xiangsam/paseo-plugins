import {
  type PluginComposer,
  type PluginScreenProps,
  useComposers,
  useHosts,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Component, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, useWindowDimensions, View } from "react-native";
import {
  archiveAgentRpc,
  archiveBotChatRpc,
  archiveWorkspaceRpc,
  type BotChatThread,
  type BotResolvedDecisionRule,
  getHubStateRpc,
  type HubHostItem,
  type HubProjectItem,
  type HubWorkerItem,
  type HubWorkspaceItem,
  newBotChatRpc,
  normalizeProjectThreadKey,
  type PersistedMessageImagesEntry,
  personalBotSettings,
  registerAppHostsRpc,
  sendToBotRpc,
} from "../shared/contracts";
import { stripInboxFeedContextBlock } from "../shared/markdown-parser";
import {
  BotChatView,
  type ComposerInsertRequest,
  type FailedSendState,
} from "./bot-chat-view";
import { mergeLiveContextUsage } from "./context-meter";
import type { ComposerAttachmentsPayload } from "./composer-attachments";
import type { PendingPreviewImage } from "./user-image-strip";
import { FilePreviewModal, type FilePreviewRequest } from "./file-preview-modal";
import type { MarkdownEntityIndex } from "./markdown";
import { MemoryTab } from "./memory-tab";
import type { ModelChoice, ThinkingChoice } from "./model-picker";
import { RoutinesTab } from "./routines-tab";
import {
  computeThreadMetrics,
  ThreadsCardContent,
  ThreadsSheetModal,
} from "./threads-panel";
import { messages } from "./translations";
import { usePaseoTypography } from "./typography";
import {
  seedEmptyBotChatCache,
  useBotChat,
  useUnifiedThreadFeeds,
} from "./use-bot-chat";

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
  projects: HubProjectItem[];
  resolvedDecisionRules?: BotResolvedDecisionRule[];
  messageImages?: PersistedMessageImagesEntry[];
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

function reuseIfJsonEqual<T>(prev: T | undefined, next: T): T {
  if (prev === undefined || prev === next) return next;
  try {
    return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
  } catch {
    return next;
  }
}

// Module-level warm cache so switching back into Personal Bot never flashes empty or re-scrolls from top
const hubStateCache = new Map<string, HubData>();
const selectedBotCache = new Map<string, string>();
const THREAD_READ_STORAGE_KEY = "paseo-personal-bot:thread-read-at";
const threadReadMemoryCache = new Map<string, number>();

function loadPersistedThreadReadAt(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of threadReadMemoryCache.entries()) out[k] = v;
  if (Platform.OS === "web") {
    try {
      const storage = (globalThis as { localStorage?: Storage }).localStorage;
      const raw = storage?.getItem(THREAD_READ_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "number" && Number.isFinite(v)) {
              out[k] = Math.max(out[k] ?? 0, v);
              threadReadMemoryCache.set(k, out[k]!);
            }
          }
        }
      }
    } catch {
      // Ignore storage failures
    }
  }
  return out;
}

function savePersistedThreadReadAt(map: Record<string, number>): void {
  for (const [k, v] of Object.entries(map)) {
    threadReadMemoryCache.set(k, v);
  }
  if (Platform.OS === "web") {
    try {
      const storage = (globalThis as { localStorage?: Storage }).localStorage;
      storage?.setItem(THREAD_READ_STORAGE_KEY, JSON.stringify(map));
    } catch {
      // Ignore storage failures
    }
  }
}

function withColorAlpha(color: string, alpha: number): string {
  const trimmed = color.trim();
  const hex = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1]!;
    const full =
      raw.length === 3
        ? raw
            .split("")
            .map((ch) => ch + ch)
            .join("")
        : raw;
    const r = Number.parseInt(full.slice(0, 2), 16);
    const g = Number.parseInt(full.slice(2, 4), 16);
    const b = Number.parseInt(full.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgb = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*[\d.]+)?\s*\)$/i,
  );
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }
  return color;
}

function isDarkHexOrRgb(color: string): boolean {
  const trimmed = color.trim();
  const hex = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  let r = 18;
  let g = 20;
  let b = 24;
  if (hex) {
    const raw = hex[1]!;
    const full =
      raw.length === 3
        ? raw
            .split("")
            .map((ch) => ch + ch)
            .join("")
        : raw;
    r = Number.parseInt(full.slice(0, 2), 16);
    g = Number.parseInt(full.slice(2, 4), 16);
    b = Number.parseInt(full.slice(4, 6), 16);
  } else {
    const rgb = trimmed.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
    if (!rgb) return true;
    r = Number(rgb[1]);
    g = Number(rgb[2]);
    b = Number(rgb[3]);
  }
  // Relative luminance heuristic
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

/**
 * Isolated error boundary so calling official `useComposers` works natively on
 * Paseo >=0.19.3 (enabling live in-place model/thinking changes within the same harness CLI)
 * while gracefully falling back on older mobile clients without PluginComposersProvider.
 */
class ComposerBridgeBoundary extends Component<
  { children: ReactNode; onUnavailable: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onUnavailable();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function LiveAgentComposerProbe({
  agentId,
  onComposer,
}: {
  agentId: string;
  onComposer: (composer: PluginComposer | null) => void;
}) {
  const composers =
    typeof useComposers === "function" ? useComposers({ agentId }) : [];
  const composer = composers[0] ?? null;
  useEffect(() => {
    onComposer(composer);
    return () => onComposer(null);
  }, [composer, onComposer]);
  return null;
}

export function PersonalBotHubScreen({
  theme,
  host,
  layout,
  navigation,
}: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const typography = usePaseoTypography(layout.compact, theme.fontSize);
  const { width: windowWidth } = useWindowDimensions();
  const toast = useToast();
  const appHosts = useHosts();
  const registerAppHosts = useRpc(registerAppHostsRpc);
  const fetchHub = useRpc(getHubStateRpc);
  const createNewChat = useRpc(newBotChatRpc);
  const archiveBotChat = useRpc(archiveBotChatRpc);
  const sendToBot = useRpc(sendToBotRpc);
  const archiveWorkspace = useRpc(archiveWorkspaceRpc);
  const archiveAgent = useRpc(archiveAgentRpc);
  const settingsState = useSettings(personalBotSettings);

  const botName =
    settingsState.status === "ready" && settingsState.values.botName.trim()
      ? settingsState.values.botName.trim()
      : t("hubTitle");

  const [tab, setTab] = useState<HubTab>("chat");
  const [confirmReset, setConfirmReset] = useState(false);
  const [threadsCollapsed, setThreadsCollapsed] = useState(false);
  const [threadsSheetOpen, setThreadsSheetOpen] = useState(false);
  const [lastReadAtByThread, setLastReadAtByThread] = useState<Record<string, number>>(() =>
    loadPersistedThreadReadAt(),
  );
  const hasHydratedHubRef = useRef(false);
  const canFloatThreadsRight = !layout.compact && windowWidth >= 1120;
  const [selectedHostId, setSelectedHostId] = useState<string>("all");
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Record<string, boolean>>({});
  const [filePreviewTarget, setFilePreviewTarget] = useState<FilePreviewRequest | null>(null);
  // Stable identity: this flows into every MarkdownView bubble; an inline arrow here re-rendered
  // (and re-parsed) the entire transcript on every hub render / streaming delta.
  const openFilePreview = useCallback((target: FilePreviewRequest) => {
    setFilePreviewTarget(target);
  }, []);
  const [composerInsert, setComposerInsert] = useState<ComposerInsertRequest | null>(null);
  const [failedSend, setFailedSend] = useState<FailedSendState | null>(null);
  const [liveComposer, setLiveComposer] = useState<PluginComposer | null>(null);

  useEffect(() => {
    if (!confirmReset) return;
    const timer = setTimeout(() => setConfirmReset(false), 4_000);
    return () => clearTimeout(timer);
  }, [confirmReset]);
  const [selectedBotAgentId, setSelectedBotAgentId] = useState<string | null>(
    () => selectedBotCache.get(host.id) ?? null,
  );
  const [busy, setBusy] = useState(false);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [pendingUserImages, setPendingUserImages] = useState<PendingPreviewImage[] | null>(null);
  const [pendingUserTargetId, setPendingUserTargetId] = useState<string | null>(null);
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
      // Structural sharing across the 12s poll: keep the previous reference for every
      // unchanged slice so threads / sibling feeds / entity index / decision rules do not
      // churn and re-render (and re-merge) the whole long-context transcript every poll.
      const prevHub = hubStateCache.get(host.id);
      const nextHub: HubData = {
        bot: reuseIfJsonEqual(prevHub?.bot, res.bot),
        botChats: reuseIfJsonEqual(prevHub?.botChats, res.botChats),
        hosts: reuseIfJsonEqual(prevHub?.hosts, res.hosts),
        summary: reuseIfJsonEqual(prevHub?.summary, res.summary),
        dispatchedWorkers: reuseIfJsonEqual(prevHub?.dispatchedWorkers, res.dispatchedWorkers),
        workspaces: reuseIfJsonEqual(prevHub?.workspaces, res.workspaces),
        projects: reuseIfJsonEqual(prevHub?.projects, res.projects ?? []),
        resolvedDecisionRules: reuseIfJsonEqual(
          prevHub?.resolvedDecisionRules,
          res.resolvedDecisionRules ?? [],
        ),
        messageImages: reuseIfJsonEqual(
          prevHub?.messageImages,
          res.messageImages ?? [],
        ),
      };
      const unchanged =
        prevHub !== undefined &&
        (Object.keys(nextHub) as Array<keyof HubData>).every((k) => nextHub[k] === prevHub[k]);
      if (!unchanged) {
        hubStateCache.set(host.id, nextHub);
        setData(nextHub);
      } else {
        setData((prev) => (prev === prevHub ? prev : prevHub));
      }
      // Seed read baseline for threads observed on first load so historical or empty
      // 0-message threads NEVER falsely show unread dots, while truly newly-created
      // message-bearing threads arriving AFTER initial hydration DO light up!
      const isInitialHubLoad = !hasHydratedHubRef.current;
      hasHydratedHubRef.current = true;
      setLastReadAtByThread((prev) => {
        let changed = false;
        const next = { ...prev };
        const now = Date.now();
        for (const th of res.botChats) {
          if (next[th.agentId] === undefined) {
            const rawTs = th.lastMessageAt || th.updatedAt;
            const updatedMs = Date.parse(rawTs);
            if (th.hasMessages === false || isInitialHubLoad) {
              next[th.agentId] =
                Math.max(now, Number.isFinite(updatedMs) ? updatedMs : now) + 10_000;
            } else {
              next[th.agentId] = Number.isFinite(updatedMs)
                ? Math.max(0, updatedMs - 2_000)
                : 1;
            }
            changed = true;
          }
        }
        if (changed) savePersistedThreadReadAt(next);
        return changed ? next : prev;
      });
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

  // Keep thread list, unread dots, and running worker badges fresh while viewing Chat
  useEffect(() => {
    if (tab !== "chat") return;
    const timer = setInterval(() => {
      void loadHub();
    }, 12_000);
    return () => clearInterval(timer);
  }, [loadHub, tab]);

  const activeBotAgentId = selectedBotAgentId ?? data?.bot?.agentId ?? null;
  const botThreads = data?.botChats ?? [];
  const generalBotAgentId = useMemo(
    () =>
      botThreads.find((th) => th.threadKind === "general")?.agentId ??
      data?.bot?.agentId ??
      null,
    [botThreads, data?.bot?.agentId],
  );
  const activeThread = useMemo(
    () => botThreads.find((th) => th.agentId === activeBotAgentId) ?? botThreads[0] ?? null,
    [activeBotAgentId, botThreads],
  );
  const isUnifiedInbox = !activeThread || activeThread.threadKind === "general";
  const siblingThreads = useMemo(
    () =>
      isUnifiedInbox && activeBotAgentId
        ? botThreads.filter((th) => th.agentId !== activeBotAgentId)
        : [],
    [activeBotAgentId, botThreads, isUnifiedInbox],
  );
  const chat = useBotChat(host.id, activeBotAgentId);
  const unifiedFeeds = useUnifiedThreadFeeds(
    host.id,
    siblingThreads,
    isUnifiedInbox && tab === "chat",
  );
  const hasOlderHistory = isUnifiedInbox
    ? chat.hasOlder || unifiedFeeds.hasOlder
    : chat.hasOlder;
  const loadingOlderHistory = isUnifiedInbox
    ? chat.loadingOlder || unifiedFeeds.loadingOlder
    : chat.loadingOlder;
  const hasLoadedOlderHistory = isUnifiedInbox
    ? chat.loadedOlderCount + unifiedFeeds.loadedOlderCount > 0
    : chat.loadedOlderCount > 0;
  const handleLoadOlderHistory = useCallback(async (): Promise<number> => {
    if (!isUnifiedInbox) {
      return await chat.loadOlder();
    }
    const [primaryAdded, siblingAdded] = await Promise.all([
      chat.hasOlder ? chat.loadOlder() : Promise.resolve(0),
      unifiedFeeds.hasOlder ? unifiedFeeds.loadOlder() : Promise.resolve(0),
    ]);
    return primaryAdded + siblingAdded;
  }, [chat, isUnifiedInbox, unifiedFeeds]);

  // Mark active thread as read whenever selected or receiving new messages while open.
  // When viewing Unified Inbox, also mark sibling threads currently displayed in Inbox as read
  // so messages the user is already reading in Inbox never keep stale blue dots!
  const unifiedFeedCountSig = useMemo(
    () => unifiedFeeds.feeds.map((f) => `${f.thread.agentId}:${f.entries.length}`).join("|"),
    [unifiedFeeds.feeds],
  );
  // Refresh hub state immediately whenever any active/sibling Vesper thread finishes a turn
  // so bot-driven `personal_bot_mark_decisions_read` rules reflect in-bubble right away.
  const prevRunningIdsRef = useRef<Set<string>>(new Set());
  const liveRunningIdsSig = useMemo(() => {
    const ids: string[] = [];
    if (activeBotAgentId && (chat.agent?.status === "running" || chat.agent?.status === "initializing")) {
      ids.push(activeBotAgentId);
    }
    for (const f of unifiedFeeds.feeds) {
      if (f.agent?.status === "running" || f.agent?.status === "initializing") {
        ids.push(f.thread.agentId);
      }
    }
    ids.sort();
    return ids.join("|");
  }, [activeBotAgentId, chat.agent?.status, unifiedFeeds.feeds]);
  useEffect(() => {
    const nextSet = new Set(liveRunningIdsSig ? liveRunningIdsSig.split("|") : []);
    let anyFinished = false;
    for (const prevId of prevRunningIdsRef.current) {
      if (!nextSet.has(prevId)) {
        anyFinished = true;
        break;
      }
    }
    prevRunningIdsRef.current = nextSet;
    if (anyFinished) {
      void loadHub();
    }
  }, [liveRunningIdsSig, loadHub]);
  useEffect(() => {
    if (!activeBotAgentId || tab !== "chat") return;
    const now = Date.now();
    const toMark: Array<{ id: string; rawTs?: string | null }> = [
      { id: activeBotAgentId, rawTs: activeThread?.lastMessageAt || activeThread?.updatedAt },
    ];
    if (isUnifiedInbox) {
      for (const th of siblingThreads) {
        toMark.push({ id: th.agentId, rawTs: th.lastMessageAt || th.updatedAt });
      }
    }
    setLastReadAtByThread((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const item of toMark) {
        const threadUpdatedMs = item.rawTs ? Date.parse(item.rawTs) : now;
        const targetMs =
          Math.max(now, Number.isFinite(threadUpdatedMs) ? threadUpdatedMs : now) + 2_000;
        if ((next[item.id] ?? 0) < targetMs - 1_500) {
          next[item.id] = targetMs;
          changed = true;
        }
      }
      if (changed) savePersistedThreadReadAt(next);
      return changed ? next : prev;
    });
  }, [
    activeBotAgentId,
    activeThread,
    chat.entries.length,
    isUnifiedInbox,
    siblingThreads,
    tab,
    unifiedFeedCountSig,
  ]);

  const botThreadsWithLiveUsage = useMemo(() => {
    const liveById = new Map<string, NonNullable<typeof chat.agent>["lastUsage"]>();
    if (chat.agent?.id && chat.agent.lastUsage) {
      liveById.set(chat.agent.id, chat.agent.lastUsage);
    }
    for (const feed of unifiedFeeds.feeds) {
      if (feed.agent?.id && feed.agent.lastUsage) {
        liveById.set(feed.agent.id, feed.agent.lastUsage);
      }
    }
    if (liveById.size === 0) return botThreads;
    let changed = false;
    const next = botThreads.map((th) => {
      const live = liveById.get(th.agentId);
      if (!live) return th;
      const merged = mergeLiveContextUsage(live, th.contextUsage);
      if (
        merged?.usedTokens === th.contextUsage?.usedTokens &&
        merged?.maxTokens === th.contextUsage?.maxTokens &&
        merged?.percentage === th.contextUsage?.percentage
      ) {
        return th;
      }
      changed = true;
      return { ...th, contextUsage: merged };
    });
    return changed ? next : botThreads;
  }, [botThreads, chat.agent, unifiedFeeds.feeds]);

  const threadMetricsMap = useMemo(
    () =>
      computeThreadMetrics(
        botThreads,
        data?.dispatchedWorkers ?? [],
        activeBotAgentId,
        lastReadAtByThread,
      ),
    [activeBotAgentId, botThreads, data?.dispatchedWorkers, lastReadAtByThread],
  );

  const otherThreadsUnreadCount = useMemo(() => {
    let count = 0;
    for (const [id, m] of threadMetricsMap.entries()) {
      if (id !== activeBotAgentId && (m.hasUnread || m.needsInputWorkers > 0)) {
        count += 1;
      }
    }
    return count;
  }, [activeBotAgentId, threadMetricsMap]);

  // Show only workers belonging to the active project thread when inside a project thread;
  // in Inbox (or custom) thread, show all active workers across projects.
  const scopedDispatchedWorkers = useMemo(() => {
    const all = data?.dispatchedWorkers ?? [];
    if (!activeThread || activeThread.threadKind !== "project" || !activeThread.projectKey) {
      return all;
    }
    const key = activeThread.projectKey;
    return all.filter((w) => {
      const wKey = normalizeProjectThreadKey(w.projectName);
      if (wKey) return wKey === key;
      return w.botAgentId === activeThread.agentId;
    });
  }, [activeThread, data?.dispatchedWorkers]);

  // Detect whether the currently focused project thread has no linked workspace/project on
  // any host yet (brand-new project onboarding state).
  const isNewUnlinkedProject = useMemo(() => {
    if (!activeThread || activeThread.threadKind !== "project" || !activeThread.projectKey) {
      return false;
    }
    const key = activeThread.projectKey;
    const hasWorkspace = (data?.workspaces ?? []).some(
      (ws) => normalizeProjectThreadKey(ws.projectName) === key,
    );
    if (hasWorkspace) return false;
    const hasProject = (data?.projects ?? []).some(
      (p) => normalizeProjectThreadKey(p.displayName) === key,
    );
    if (hasProject) return false;
    return scopedDispatchedWorkers.length === 0;
  }, [activeThread, data?.projects, data?.workspaces, scopedDispatchedWorkers.length]);
  // or messaging a worker, or after an auto-report finishes) so LiveWorkerStrip stays current.
  const prevChatStatusRef = useRef<string | null>(null);
  useEffect(() => {
    const status = chat.agent?.status ?? null;
    const prev = prevChatStatusRef.current;
    prevChatStatusRef.current = status;
    if (prev && status && prev !== status && (prev === "running" || prev === "initializing")) {
      void loadHub();
    }
  }, [chat.agent?.status, loadHub]);

  // Clear optimistic pending bubble once real timeline entries arrive (in active thread or sibling feed)
  useEffect(() => {
    if (!pendingUserText) return;
    const arrivedInPrimary = chat.entries.some(
      (e) =>
        e.item.type === "user_message" &&
        "text" in e.item &&
        typeof e.item.text === "string" &&
        stripInboxFeedContextBlock(e.item.text) === pendingUserText,
    );
    const arrivedInSibling = unifiedFeeds.feeds.some((f) =>
      f.entries.some(
        (e) =>
          e.item.type === "user_message" &&
          "text" in e.item &&
          typeof e.item.text === "string" &&
          stripInboxFeedContextBlock(e.item.text) === pendingUserText,
      ),
    );
    if (arrivedInPrimary || arrivedInSibling) {
      setPendingUserText(null);
      setPendingUserImages(null);
      setPendingUserTargetId(null);
    }
  }, [chat.entries, pendingUserText, unifiedFeeds.feeds]);

  const hosts = data?.hosts ?? [];
  const multiHost = hosts.length > 1;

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

  const openWorkspacePreservingSidebar = useCallback(
    (serverId: string, workspaceId: string) => {
      navigation?.openWorkspace({ workspaceId, serverId });
    },
    [navigation],
  );

  const markdownEntityIndex = useMemo<MarkdownEntityIndex>(() => {
    const agentsByKey = new Map<
      string,
      {
        agentId: string;
        hostId: string;
        title?: string;
        workspaceName?: string;
        provider?: string;
        status?: string;
      }
    >();
    const workspacesById = new Map<string, { workspaceId: string; hostId: string; title?: string }>();

    const indexAgent = (entry: {
      agentId: string;
      hostId: string;
      title?: string;
      workspaceName?: string;
      provider?: string;
      status?: string;
    }) => {
      const prev = agentsByKey.get(entry.agentId);
      const merged = {
        agentId: entry.agentId,
        hostId: entry.hostId || prev?.hostId || host.id,
        title: entry.title || prev?.title,
        workspaceName: entry.workspaceName || prev?.workspaceName,
        provider: entry.provider || prev?.provider,
        status: entry.status || prev?.status,
      };
      agentsByKey.set(merged.agentId, merged);
      if (merged.agentId.length >= 8) {
        agentsByKey.set(merged.agentId.slice(0, 8), merged);
      }
      if (merged.agentId.length >= 7) {
        agentsByKey.set(merged.agentId.slice(0, 7), merged);
      }
    };

    for (const ws of data?.workspaces ?? []) {
      workspacesById.set(ws.id, {
        workspaceId: ws.id,
        hostId: ws.hostId,
        title: ws.title,
      });
      if (ws.primaryAgentId) {
        indexAgent({
          agentId: ws.primaryAgentId,
          hostId: ws.hostId,
          workspaceName: ws.title,
        });
      }
      for (const ag of ws.agents ?? []) {
        indexAgent({
          agentId: ag.agentId,
          hostId: ws.hostId,
          title: ag.title,
          workspaceName: ws.title,
          provider: ag.provider,
          status: ag.status,
        });
      }
    }

    for (const w of data?.dispatchedWorkers ?? []) {
      indexAgent({
        agentId: w.agentId,
        hostId: w.hostId,
        title: w.taskTitle,
        workspaceName: w.workspaceName,
        provider: w.provider,
        status: w.status,
      });
    }

    return {
      defaultHostId: host.id,
      agentsByKey,
      workspacesById,
    };
  }, [data?.dispatchedWorkers, data?.workspaces, host.id]);

  const handleSelectThread = useCallback(
    (agentId: string) => {
      setConfirmReset(false);
      setPendingUserText(null);
      setFailedSend(null);
      selectedBotCache.set(host.id, agentId);
      setSelectedBotAgentId(agentId);
      setTab("chat");
      const target = botThreads.find((th) => th.agentId === agentId);
      const rawTs = target?.lastMessageAt || target?.updatedAt;
      const tsMs = rawTs ? Date.parse(rawTs) : Date.now();
      const markMs = Math.max(Date.now(), Number.isFinite(tsMs) ? tsMs : Date.now()) + 2_000;
      setLastReadAtByThread((prev) => {
        const next = { ...prev, [agentId]: markMs };
        savePersistedThreadReadAt(next);
        return next;
      });
    },
    [botThreads, host.id],
  );

  const handleCreateProjectThread = useCallback(
    async (input: { title: string; projectName?: string }) => {
      setBusy(true);
      try {
        const res = await createNewChat({
          mode: "thread",
          title: input.title,
          ...(input.projectName
            ? { projectName: input.projectName, threadKind: "project" as const }
            : { threadKind: "custom" as const }),
        });
        if (!res.ok || !res.agentId) {
          toast.error(res.error ?? "Failed to create thread");
          return;
        }
        if (res.created) {
          seedEmptyBotChatCache(host.id, res.agentId);
        }
        selectedBotCache.set(host.id, res.agentId);
        setSelectedBotAgentId(res.agentId);
        setPendingUserText(null);
        setTab("chat");
        setLastReadAtByThread((prev) => {
          const next = { ...prev, [res.agentId!]: Date.now() + 10_000 };
          savePersistedThreadReadAt(next);
          return next;
        });
        toast.show(`${t("threadCreatedToast" as never)}: ${res.title || input.title}`, {
          variant: "success",
        });
        await loadHub();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [createNewChat, host.id, loadHub, t, toast],
  );

  const handleArchiveThread = useCallback(
    async (agentId: string) => {
      setBusy(true);
      try {
        const res = await archiveBotChat({ agentId });
        if (!res.ok) {
          toast.error(res.error ?? "Failed to archive thread");
          return;
        }
        if (res.nextAgentId) {
          selectedBotCache.set(host.id, res.nextAgentId);
          setSelectedBotAgentId(res.nextAgentId);
        }
        toast.show(t("threadArchivedToast" as never), { variant: "success" });
        await loadHub();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [archiveBotChat, host.id, loadHub, t, toast],
  );

  const handleNewThread = useCallback(async () => {
    if (chat.entries.length === 0 && !pendingUserText) {
      setConfirmReset(false);
      toast.show(t("alreadyFreshChatToast"), { variant: "info" });
      return;
    }
    if (!confirmReset) {
      setConfirmReset(true);
      return;
    }
    setConfirmReset(false);
    setBusy(true);
    try {
      const res = await createNewChat({
        ...(activeBotAgentId ? { replaceEmptyAgentId: activeBotAgentId } : {}),
        carryContext: false,
      });
      if (!res.ok || !res.agentId) {
        toast.error(res.error ?? "Failed to reset Vesper conversation");
        return;
      }
      seedEmptyBotChatCache(host.id, res.agentId);
      selectedBotCache.set(host.id, res.agentId);
      setSelectedBotAgentId(res.agentId);
      setPendingUserText(null);
      setTab("chat");
      toast.show(t("chatResetToast"), { variant: "success" });
      await loadHub();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [activeBotAgentId, chat.entries.length, confirmReset, createNewChat, host.id, loadHub, pendingUserText, t, toast]);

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

        // Same harness CLI (e.g. pi -> pi or claude -> claude): switch model IN-PLACE
        // on the active session without resetting conversation history!
        const currentProviderId =
          chat.agent?.provider || liveComposer?.agent.provider || "";
        if (
          activeBotAgentId &&
          liveComposer &&
          currentProviderId &&
          currentProviderId === choice.provider
        ) {
          try {
            await liveComposer.setModel(choice.modelId);
            if (nextThinking) {
              await liveComposer.setThinking(nextThinking).catch(() => undefined);
            }
            await chat.refresh();
            toast.show(`${t("modelSwitchedToast")}: ${choice.label}`, { variant: "success" });
            void loadHub();
            return;
          } catch {
            // Provider refused live model change — fall through to seamless single-thread handoff
          }
        }

        // Different harness CLI (or provider refused live switch): keep strictly 1 thread,
        // archive the previous session softly, and hand off recent turns automatically.
        const hadMessages = chat.entries.length > 0;
        const res = await createNewChat({
          provider: choice.fullSpec,
          ...(nextThinking ? { thinkingOptionId: nextThinking } : {}),
          ...(activeBotAgentId ? { replaceEmptyAgentId: activeBotAgentId } : {}),
          carryContext: hadMessages,
        });
        if (!res.ok || !res.agentId) {
          toast.error(res.error ?? "Failed to switch model");
          return;
        }
        seedEmptyBotChatCache(host.id, res.agentId);
        selectedBotCache.set(host.id, res.agentId);
        setSelectedBotAgentId(res.agentId);
        setPendingUserText(null);
        toast.show(
          `${hadMessages ? t("modelSwitchedHarnessToast") : t("modelSwitchedToast")}: ${choice.label}`,
          { variant: "success" },
        );
        await loadHub();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [
      activeBotAgentId,
      chat,
      createNewChat,
      host.id,
      liveComposer,
      loadHub,
      settingsState,
      t,
      toast,
    ],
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

        // Always try live in-place thinking change on the active session first!
        if (activeBotAgentId && liveComposer) {
          try {
            await liveComposer.setThinking(choice.id);
            await chat.refresh();
            toast.show(`${t("thinkingSwitchedToast")}: ${choice.label}`, {
              variant: "success",
            });
            void loadHub();
            return;
          } catch {
            // Fall through to seamless single-thread handoff
          }
        }

        const hadMessages = chat.entries.length > 0;
        const res = await createNewChat({
          ...(currentProvider ? { provider: currentProvider } : {}),
          thinkingOptionId: choice.id,
          ...(activeBotAgentId ? { replaceEmptyAgentId: activeBotAgentId } : {}),
          carryContext: hadMessages,
        });
        if (!res.ok || !res.agentId) {
          toast.error(res.error ?? "Failed to switch reasoning effort");
          return;
        }
        seedEmptyBotChatCache(host.id, res.agentId);
        selectedBotCache.set(host.id, res.agentId);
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
    [
      activeBotAgentId,
      chat,
      createNewChat,
      host.id,
      liveComposer,
      loadHub,
      settingsState,
      t,
      toast,
    ],
  );

  const handleSendPrompt = useCallback(
    async (
      rawText: string,
      explicitTargetAgentId?: string | null,
      options?: { switchToTarget?: boolean; attachments?: ComposerAttachmentsPayload },
    ): Promise<boolean> => {
      const text = rawText.trim();
      const attachments = options?.attachments;
      const imageCount = attachments?.images?.length ?? 0;
      const fileCount = attachments?.files?.length ?? 0;
      if (!text && imageCount === 0 && fileCount === 0) return false;
      const optimisticText =
        text ||
        (imageCount > 0 && fileCount === 0
          ? imageCount === 1
            ? "[Attached 1 image]"
            : `[Attached ${imageCount} images]`
          : fileCount === 1
            ? `[Attached file: ${attachments?.fileNames?.[0] ?? "file"}]`
            : `[Attached ${fileCount} files]`);
      const targetId = explicitTargetAgentId || activeBotAgentId;
      const isCrossThreadReplyFromInbox =
        Boolean(explicitTargetAgentId) &&
        explicitTargetAgentId !== activeBotAgentId &&
        !options?.switchToTarget;
      setConfirmReset(false);
      setFailedSend(null);
      setBusy(true);
      setPendingUserText(optimisticText);
      setPendingUserImages(
        attachments?.previewImages && attachments.previewImages.length > 0
          ? attachments.previewImages
          : null,
      );
      setPendingUserTargetId(targetId ?? null);
      setTab("chat");
      try {
        const res = await sendToBot({
          prompt: text,
          ...(targetId ? { agentId: targetId } : {}),
          ...(attachments?.images?.length ? { images: attachments.images } : {}),
          ...(attachments?.files?.length ? { files: attachments.files } : {}),
        });
        if (!res.ok || !res.agentId) {
          const errMsg = res.error ?? "Failed to send prompt";
          setPendingUserText(null);
          setPendingUserImages(null);
          setPendingUserTargetId(null);
          setFailedSend({
            text,
            error: errMsg,
            ...(attachments ? { attachments } : {}),
          });
          toast.error(errMsg);
          return false;
        }
        if (isCrossThreadReplyFromInbox) {
          setLastReadAtByThread((prev) => {
            const next = { ...prev, [res.agentId!]: Date.now() + 2_000 };
            savePersistedThreadReadAt(next);
            return next;
          });
          await unifiedFeeds.refreshAgent(res.agentId);
          await loadHub();
          // If attachments were expanded server-side (e.g. appended file paths), clear optimistic state after refresh.
          if (fileCount > 0 || !text) {
            setPendingUserText(null);
            setPendingUserImages(null);
            setPendingUserTargetId(null);
          }
          return true;
        }
        selectedBotCache.set(host.id, res.agentId);
        setSelectedBotAgentId(res.agentId);
        await loadHub();
        await chat.refresh();
        if (fileCount > 0 || !text) {
          setPendingUserText(null);
          setPendingUserImages(null);
          setPendingUserTargetId(null);
        }
        return true;
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        setPendingUserText(null);
        setPendingUserImages(null);
        setPendingUserTargetId(null);
        setFailedSend({
          text,
          error: errMsg,
          ...(attachments ? { attachments } : {}),
        });
        toast.error(errMsg);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [activeBotAgentId, chat, host.id, loadHub, sendToBot, toast, unifiedFeeds],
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

  const handleArchiveAgent = useCallback(
    async (hostId: string, agentId: string) => {
      setBusy(true);
      try {
        const res = await archiveAgent({ hostId, agentId });
        if (!res.ok) {
          toast.error(res.error ?? "Failed to archive agent tab");
          return;
        }
        toast.show(t("agentArchivedToast"), { variant: "success" });
        await loadHub();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [archiveAgent, loadHub, t, toast],
  );

  const dailyBriefPrompt =
    "Call personal_bot_overview and give me a crisp Markdown daily briefing grouped by host covering all active workspaces, running agents, items needing attention, and recommended next actions.";

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {activeBotAgentId ? (
        <ComposerBridgeBoundary onUnavailable={() => setLiveComposer(null)}>
          <LiveAgentComposerProbe
            agentId={activeBotAgentId}
            onComposer={setLiveComposer}
          />
        </ComposerBridgeBoundary>
      ) : null}

      {/* Tab 1: Full-height embedded chat + optional floating top-right Threads card */}
      {tab === "chat" ? (
        <View style={{ flex: 1, position: "relative" }}>
          <BotChatView
            theme={theme}
            compact={layout.compact}
            hubLoading={data === null}
            botName={botName}
            botHostId={host.id}
            activeBotAgentId={activeBotAgentId}
            activeThread={activeThread}
            availableThreads={botThreads}
            resolvedDecisionRules={data?.resolvedDecisionRules}
            messageImages={data?.messageImages}
            isNewUnlinkedProject={isNewUnlinkedProject}
            unifiedSiblingFeeds={isUnifiedInbox ? unifiedFeeds.feeds : undefined}
            configuredProvider={
              settingsState.status === "ready" ? settingsState.values.provider : ""
            }
            configuredThinkingOptionId={
              settingsState.status === "ready" ? settingsState.values.thinkingOptionId : ""
            }
            pendingUserText={pendingUserText}
            pendingUserImages={pendingUserImages}
            pendingUserTargetId={pendingUserTargetId}
            hosts={hosts}
            dispatchedWorkers={scopedDispatchedWorkers}
            chat={chat}
            hasOlderHistory={hasOlderHistory}
            loadingOlderHistory={loadingOlderHistory}
            hasLoadedOlderHistory={hasLoadedOlderHistory}
            onLoadOlderHistory={handleLoadOlderHistory}
            busy={busy}
            onSend={(text, targetAgentId, attachments) =>
              handleSendPrompt(
                text,
                targetAgentId,
                attachments ? { attachments } : undefined,
              )
            }
            onSelectThread={handleSelectThread}
            onRespondPermissionForAgent={unifiedFeeds.respondPermissionForAgent}
            onStopAgent={unifiedFeeds.stopAgent}
            entityIndex={markdownEntityIndex}
            insertRequest={composerInsert}
            failedSend={failedSend}
            onRetryFailedSend={() => {
              if (failedSend) {
                void handleSendPrompt(
                  failedSend.text,
                  null,
                  failedSend.attachments
                    ? { attachments: failedSend.attachments }
                    : undefined,
                );
              }
            }}
            onDismissFailedSend={() => setFailedSend(null)}
            onSelectModel={(choice) => void handleSelectModel(choice)}
            onSelectThinking={(choice) => void handleSelectThinking(choice)}
            onOpenWorker={openWorkerPreservingSidebar}
            onOpenWorkspace={openWorkspacePreservingSidebar}
            onOpenFile={openFilePreview}
            onWorkerPermissionResponded={() => void loadHub()}
          />

          {canFloatThreadsRight && !threadsCollapsed && botThreads.length > 0 ? (
            <View
              style={[
                {
                  position: "absolute",
                  top: 60,
                  right: 22,
                  width: 224,
                  zIndex: 20,
                  borderRadius: 14,
                  borderWidth: 1,
                  borderColor: isDarkHexOrRgb(theme.colors.surface0)
                    ? "rgba(255, 255, 255, 0.075)"
                    : "rgba(15, 23, 42, 0.085)",
                  backgroundColor: withColorAlpha(
                    theme.colors.surface1,
                    isDarkHexOrRgb(theme.colors.surface0) ? 0.56 : 0.72,
                  ),
                  overflow: "hidden",
                },
                Platform.OS === "web"
                  ? ({
                      backdropFilter: "blur(24px) saturate(170%)",
                      WebkitBackdropFilter: "blur(24px) saturate(170%)",
                      boxShadow: isDarkHexOrRgb(theme.colors.surface0)
                        ? "0 12px 32px -12px rgba(0, 0, 0, 0.56), inset 0 0.5px 0 rgba(255, 255, 255, 0.11)"
                        : "0 10px 26px -10px rgba(15, 23, 42, 0.10), inset 0 0.5px 0 rgba(255, 255, 255, 0.90)",
                    } as never)
                  : null,
              ]}
            >
              <ThreadsCardContent
                theme={theme}
                t={t as unknown as (key: never) => string}
                threads={botThreadsWithLiveUsage}
                activeThreadId={activeBotAgentId}
                workers={data?.dispatchedWorkers ?? []}
                workspaces={data?.workspaces ?? []}
                projects={data?.projects ?? []}
                lastReadAtByThread={lastReadAtByThread}
                busy={busy}
                onSelectThread={handleSelectThread}
                onCreateThread={handleCreateProjectThread}
                onArchiveThread={handleArchiveThread}
                onCollapse={() => setThreadsCollapsed(true)}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Tab 2: Today / Multi-Host Workspace Lifecycle Dashboard */}
      {tab === "today" ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            padding: layout.compact ? 14 : 24,
            paddingTop: layout.compact ? 54 : 60,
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
                onPress={() =>
                  void handleSendPrompt(dailyBriefPrompt, generalBotAgentId, {
                    switchToTarget: true,
                  })
                }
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
                {filteredWorkspaces.map((ws, idx) => {
                  const wsKey = `${ws.hostId}:${ws.id}`;
                  const wsAgents = ws.agents ?? [];
                  const expanded = Boolean(expandedWorkspaces[wsKey]);
                  const canExpand = wsAgents.length > 0;

                  return (
                    <View
                      key={wsKey}
                      style={{
                        borderTopWidth: idx > 0 ? 1 : 0,
                        borderTopColor: theme.colors.border,
                      }}
                    >
                      <View
                        style={{
                          paddingHorizontal: 14,
                          paddingVertical: 11,
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                        }}
                      >
                        <Pressable
                          disabled={!canExpand}
                          onPress={() =>
                            setExpandedWorkspaces((prev) => ({
                              ...prev,
                              [wsKey]: !prev[wsKey],
                            }))
                          }
                          style={{ flex: 1, minWidth: 0, gap: 2 }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                            {canExpand ? (
                              <Icon
                                name={expanded ? "ChevronDown" : "ChevronRight"}
                                size={12}
                                color={theme.colors.foregroundMuted}
                              />
                            ) : (
                              <View style={{ width: 12 }} />
                            )}
                            {wsAgents[0]?.provider && ProviderIcon ? (
                              <View style={{ position: "relative", width: 17, height: 17, alignItems: "center", justifyContent: "center" }}>
                                <ProviderIcon
                                  provider={wsAgents[0].provider.split("/")[0] || wsAgents[0].provider}
                                  hostId={ws.hostId}
                                  size={14}
                                  color={theme.colors.foreground}
                                />
                                {ws.attentionCount > 0 || ws.runningCount > 0 ? (
                                  <View
                                    style={{
                                      position: "absolute",
                                      right: -1,
                                      bottom: -1,
                                      width: 6,
                                      height: 6,
                                      borderRadius: 999,
                                      backgroundColor:
                                        ws.attentionCount > 0
                                          ? theme.colors.statusWarning
                                          : theme.colors.accent,
                                      borderWidth: 1,
                                      borderColor: theme.colors.surface1,
                                    }}
                                  />
                                ) : null}
                              </View>
                            ) : (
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
                            )}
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
                            style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, paddingLeft: 25 }}
                            numberOfLines={1}
                          >
                            {ws.projectName} · {ws.agentCount} {t("agentsCount")} · {formatAge(ws.lastActivityAt)}
                          </Text>
                        </Pressable>

                        <View style={{ flexDirection: "row", gap: 6 }}>
                          {normalizeProjectThreadKey(ws.projectName) ? (
                            <Pressable
                              disabled={busy}
                              onPress={() =>
                                void handleCreateProjectThread({
                                  title: ws.projectName,
                                  projectName: ws.projectName,
                                })
                              }
                              style={({ pressed }) => ({
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 4,
                                paddingHorizontal: 9,
                                paddingVertical: 5,
                                borderRadius: 8,
                                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                                opacity: busy ? 0.5 : 1,
                              })}
                            >
                              <Icon name="Hash" size={11.5} color={theme.colors.accent} />
                              <Text style={{ color: theme.colors.accent, fontSize: 12 }}>
                                {t("openProjectThreadAction" as never)}
                              </Text>
                            </Pressable>
                          ) : null}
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

                      {expanded && wsAgents.length > 0 ? (
                        <View
                          style={{
                            paddingLeft: 32,
                            paddingRight: 14,
                            paddingBottom: 10,
                            gap: 4,
                          }}
                        >
                          {wsAgents.map((ag) => (
                            <View
                              key={ag.agentId}
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                                paddingHorizontal: 10,
                                paddingVertical: 7,
                                borderRadius: 8,
                                backgroundColor: theme.colors.surface0,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                              }}
                            >
                              <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                  {ag.provider && ProviderIcon ? (
                                    <View style={{ position: "relative", width: 16, height: 16, alignItems: "center", justifyContent: "center" }}>
                                      <ProviderIcon
                                        provider={ag.provider.split("/")[0] || ag.provider}
                                        hostId={ws.hostId}
                                        size={13}
                                        color={theme.colors.foreground}
                                      />
                                      <View
                                        style={{
                                          position: "absolute",
                                          right: -1,
                                          bottom: -1,
                                          width: 5.5,
                                          height: 5.5,
                                          borderRadius: 999,
                                          backgroundColor:
                                            ag.status === "needs_input"
                                              ? theme.colors.statusWarning
                                              : ag.status === "running"
                                                ? theme.colors.accent
                                                : ag.status === "failed"
                                                  ? theme.colors.statusDanger
                                                  : theme.colors.foregroundMuted,
                                          borderWidth: 1,
                                          borderColor: theme.colors.surface0,
                                        }}
                                      />
                                    </View>
                                  ) : (
                                    <View
                                      style={{
                                        width: 5.5,
                                        height: 5.5,
                                        borderRadius: 999,
                                        backgroundColor:
                                          ag.status === "needs_input"
                                            ? theme.colors.statusWarning
                                            : ag.status === "running"
                                              ? theme.colors.accent
                                              : ag.status === "failed"
                                                ? theme.colors.statusDanger
                                                : theme.colors.foregroundMuted,
                                      }}
                                    />
                                  )}
                                  <Text
                                    style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500" }}
                                    numberOfLines={1}
                                  >
                                    {ag.title}
                                  </Text>
                                  {ag.isStale ? (
                                    <Text style={{ color: theme.colors.statusWarning, fontSize: 10.5 }}>
                                      · {t("staleBadge")}
                                    </Text>
                                  ) : null}
                                </View>
                                <Text
                                  style={{ color: theme.colors.foregroundMuted, fontSize: 11, paddingLeft: 11 }}
                                  numberOfLines={1}
                                >
                                  {ag.provider} · {formatAge(ag.updatedAt)}
                                </Text>
                              </View>
                              <View style={{ flexDirection: "row", gap: 4 }}>
                                <Pressable
                                  onPress={() =>
                                    navigation?.openAgent({
                                      agentId: ag.agentId,
                                      serverId: ws.hostId,
                                    })
                                  }
                                  style={({ pressed }) => ({
                                    paddingHorizontal: 8,
                                    paddingVertical: 4,
                                    borderRadius: 6,
                                    backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                                  })}
                                >
                                  <Text style={{ color: theme.colors.foreground, fontSize: 11.5 }}>
                                    {t("openAction")}
                                  </Text>
                                </Pressable>
                                <Pressable
                                  disabled={busy}
                                  onPress={() => void handleArchiveAgent(ws.hostId, ag.agentId)}
                                  style={({ pressed }) => ({
                                    paddingHorizontal: 8,
                                    paddingVertical: 4,
                                    borderRadius: 6,
                                    backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                                    opacity: busy ? 0.5 : 1,
                                  })}
                                >
                                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                                    {t("archiveAgentAction")}
                                  </Text>
                                </Pressable>
                              </View>
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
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
            paddingTop: layout.compact ? 54 : 60,
            alignItems: "center",
          }}
        >
          <View style={{ width: "100%", maxWidth: typography.contentMaxWidth }}>
            <RoutinesTab
              theme={theme}
              activeBotAgentId={generalBotAgentId}
              onRoutineStarted={(agentId) => {
                selectedBotCache.set(host.id, agentId);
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
            paddingTop: layout.compact ? 54 : 60,
            alignItems: "center",
          }}
        >
          <View style={{ width: "100%", maxWidth: typography.contentMaxWidth }}>
            <MemoryTab
              theme={theme}
              activeBotAgentId={generalBotAgentId}
              entityIndex={markdownEntityIndex}
              onOpenAgent={openWorkerPreservingSidebar}
              onOpenWorkspace={openWorkspacePreservingSidebar}
              onOpenFile={openFilePreview}
              onTidyStarted={(agentId) => {
                selectedBotCache.set(host.id, agentId);
                setSelectedBotAgentId(agentId);
                setTab("chat");
                void loadHub();
                void chat.refresh();
              }}
            />
          </View>
        </ScrollView>
      ) : null}

      {/* Unified floating liquid-glass pill overlay (desktop + mobile) */}
      {(() => {
        const dark = isDarkHexOrRgb(theme.colors.surface0);
        const glassTrackBg =
          Platform.OS === "web"
            ? dark
              ? "rgba(22, 25, 34, 0.54)"
              : "rgba(255, 255, 255, 0.68)"
            : withColorAlpha(theme.colors.surface2, 0.92);
        const glassBorder = dark ? "rgba(255, 255, 255, 0.085)" : "rgba(15, 23, 42, 0.085)";
        const activePillBg = dark ? "rgba(255, 255, 255, 0.105)" : "rgba(15, 23, 42, 0.075)";
        const pressedPillBg = dark ? "rgba(255, 255, 255, 0.065)" : "rgba(15, 23, 42, 0.048)";
        const webGlassChrome =
          Platform.OS === "web"
            ? ({
                backdropFilter: "blur(26px) saturate(180%)",
                WebkitBackdropFilter: "blur(26px) saturate(180%)",
                boxShadow: dark
                  ? "0 10px 30px -8px rgba(0, 0, 0, 0.54), inset 0 0.5px 0 rgba(255, 255, 255, 0.14), inset 0 -0.5px 0 rgba(0, 0, 0, 0.28)"
                  : "0 8px 24px -6px rgba(15, 23, 42, 0.10), inset 0 0.5px 0 rgba(255, 255, 255, 0.92)",
              } as never)
            : null;
        const webActiveChrome =
          Platform.OS === "web"
            ? ({
                boxShadow: dark
                  ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.14), 0 1px 4px rgba(0, 0, 0, 0.22)"
                  : "inset 0 0.5px 0 rgba(255, 255, 255, 0.85), 0 1px 3px rgba(15, 23, 42, 0.07)",
              } as never)
            : null;

        return (
          <View
            pointerEvents="box-none"
            style={[
              {
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                zIndex: 25,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: layout.compact ? 14 : 22,
                paddingTop: layout.compact ? 6 : 10,
                paddingBottom: layout.compact ? 6 : 14,
                gap: 8,
                backgroundColor: "transparent",
              },
              Platform.OS === "web" && !layout.compact
                ? ({
                    backgroundImage: `linear-gradient(to bottom, ${withColorAlpha(theme.colors.surface0, 0.88)} 0%, ${withColorAlpha(theme.colors.surface0, 0.42)} 55%, rgba(0, 0, 0, 0) 100%)`,
                  } as never)
                : null,
            ]}
          >
            {/* Left spacer keeps segmented pill mathematically dead-centered */}
            <View
              pointerEvents="none"
              style={
                layout.compact
                  ? { width: confirmReset ? 0 : 32, flexShrink: 0 }
                  : { flex: 1, minWidth: 0 }
              }
            />

            <View
              style={[
                {
                  flexDirection: "row",
                  alignItems: "center",
                  padding: 3,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: glassBorder,
                  backgroundColor: glassTrackBg,
                  flexShrink: 1,
                  shadowColor: "#000",
                  shadowOpacity: 0.28,
                  shadowRadius: 12,
                  shadowOffset: { width: 0, height: 4 },
                },
                webGlassChrome,
              ]}
            >
              {(
                [
                  { id: "chat", label: t("tabChat") },
                  { id: "today", label: t("tabToday") },
                  { id: "routines", label: layout.compact ? t("tabRoutinesShort") : t("tabRoutines") },
                  { id: "memory", label: layout.compact ? t("tabMemoryShort") : t("tabMemory") },
                ] as const
              ).map((item) => {
                const active = tab === item.id;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    onPress={() => setTab(item.id)}
                    style={({ pressed }) => [
                      {
                        paddingHorizontal: layout.compact ? 12 : 14,
                        paddingVertical: layout.compact ? 5.5 : 5,
                        borderRadius: 999,
                        backgroundColor: active
                          ? activePillBg
                          : pressed
                            ? pressedPillBg
                            : "transparent",
                      },
                      active ? webActiveChrome : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: layout.compact ? 12.5 : 13,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View
              pointerEvents="box-none"
              style={
                layout.compact
                  ? { flexDirection: "row", alignItems: "center", flexShrink: 0 }
                  : {
                      flex: 1,
                      minWidth: 0,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "flex-end",
                    }
              }
            >
              {tab === "chat" ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  {(!canFloatThreadsRight || threadsCollapsed) && botThreads.length > 0 ? (
                    <Pressable
                      onPress={() => {
                        if (canFloatThreadsRight) {
                          setThreadsCollapsed(false);
                        } else {
                          setThreadsSheetOpen(true);
                        }
                      }}
                      accessibilityLabel="Toggle threads"
                      style={({ pressed }) => [
                        {
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "center",
                          gap: 5,
                          minWidth: 32,
                          height: 32,
                          paddingHorizontal: layout.compact ? 8 : 11,
                          borderRadius: 999,
                          borderWidth: 1,
                          borderColor:
                            otherThreadsUnreadCount > 0 ? theme.colors.accent : glassBorder,
                          backgroundColor: pressed ? activePillBg : glassTrackBg,
                          shadowColor: "#000",
                          shadowOpacity: 0.28,
                          shadowRadius: 12,
                          shadowOffset: { width: 0, height: 4 },
                        },
                        webGlassChrome,
                      ]}
                    >
                      <Icon
                        name={
                          activeThread?.threadKind === "project"
                            ? "Hash"
                            : "PanelRightOpen"
                        }
                        size={13}
                        color={theme.colors.foreground}
                      />
                      {!layout.compact ? (
                        <Text
                          numberOfLines={1}
                          style={{
                            maxWidth: 112,
                            color: theme.colors.foreground,
                            fontSize: 12.5,
                            fontWeight: "500",
                          }}
                        >
                          {activeThread?.threadKind === "general"
                            ? t("threadGeneralLabel" as never)
                            : activeThread?.title || t("threadsPanelTitle" as never)}
                        </Text>
                      ) : null}
                      {otherThreadsUnreadCount > 0 ? (
                        <View
                          style={{
                            width: 6.5,
                            height: 6.5,
                            borderRadius: 999,
                            backgroundColor: theme.colors.accent,
                          }}
                        />
                      ) : null}
                    </Pressable>
                  ) : null}

                  <Pressable
                    disabled={busy}
                    onPress={() => void handleNewThread()}
                    style={({ pressed }) => [
                      {
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 5,
                        minWidth: 32,
                        height: 32,
                        paddingHorizontal: confirmReset ? 11 : layout.compact ? 0 : 12,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: confirmReset ? theme.colors.statusWarning : glassBorder,
                        backgroundColor: confirmReset || pressed ? activePillBg : glassTrackBg,
                        opacity: busy ? 0.5 : 1,
                        shadowColor: "#000",
                        shadowOpacity: 0.28,
                        shadowRadius: 12,
                        shadowOffset: { width: 0, height: 4 },
                      },
                      webGlassChrome,
                    ]}
                  >
                    <Icon
                      name="SquarePen"
                      size={13.5}
                      color={confirmReset ? theme.colors.statusWarning : theme.colors.foreground}
                    />
                    {confirmReset ? (
                      <Text
                        style={{
                          color: theme.colors.statusWarning,
                          fontSize: 12,
                          fontWeight: "600",
                        }}
                      >
                        {t("confirmResetChat")}
                      </Text>
                    ) : !layout.compact ? (
                      <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500" }}>
                        {t("newChat")}
                      </Text>
                    ) : null}
                  </Pressable>
                </View>
              ) : (
                <Pressable
                  onPress={() => void loadHub()}
                  style={({ pressed }) => [
                    {
                      width: 32,
                      height: 32,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: glassBorder,
                      backgroundColor: pressed ? activePillBg : glassTrackBg,
                      alignItems: "center",
                      justifyContent: "center",
                      shadowColor: "#000",
                      shadowOpacity: 0.28,
                      shadowRadius: 12,
                      shadowOffset: { width: 0, height: 4 },
                    },
                    webGlassChrome,
                  ]}
                >
                  <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
                </Pressable>
              )}
            </View>
          </View>
        );
      })()}

      <ThreadsSheetModal
        visible={threadsSheetOpen}
        onClose={() => setThreadsSheetOpen(false)}
        theme={theme}
        t={t as unknown as (key: never) => string}
        threads={botThreadsWithLiveUsage}
        activeThreadId={activeBotAgentId}
        workers={data?.dispatchedWorkers ?? []}
        workspaces={data?.workspaces ?? []}
        projects={data?.projects ?? []}
        lastReadAtByThread={lastReadAtByThread}
        busy={busy}
        onSelectThread={handleSelectThread}
        onCreateThread={handleCreateProjectThread}
        onArchiveThread={handleArchiveThread}
      />

      <FilePreviewModal
        target={filePreviewTarget}
        theme={theme}
        typography={typography}
        compact={layout.compact}
        onOpenFile={(next) => setFilePreviewTarget(next)}
        onQuoteToChat={(snippet) => {
          setTab("chat");
          setComposerInsert({ id: Date.now(), text: snippet, mode: "append" });
        }}
        onClose={() => setFilePreviewTarget(null)}
      />
    </View>
  );
}
