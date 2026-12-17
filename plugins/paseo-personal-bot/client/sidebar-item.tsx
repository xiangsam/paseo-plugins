import {
  getPaseoClient,
  type PluginSidebarItemProps,
  useHosts,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, Platform, Pressable, Text, View } from "react-native";
import {
  BOT_ROLE_COMMANDER,
  BOT_ROLE_HOUSEKEEPER,
  BOT_ROLE_LABEL,
  getDelegatedParentAgentId,
  getHubStateRpc,
  isDelegatedSubagent,
  PERSONAL_BOT_HUB_SCREEN_ID,
  type PendingDecisionItem,
  personalBotSettings,
  registerAppHostsRpc,
} from "../shared/contracts";
import {
  classifySidebarAgentStatus,
  countUnreadCommanderThreads,
  countUnreadPendingDecisions,
  resolveSidebarOnlineHostIds,
  type SidebarBotLiveStatus,
} from "../shared/sidebar-status";
import { PASEO_BUTTERFLY_ICON } from "./butterfly-icon";
import {
  getLiveUnreadDecisionKeys,
  loadPersistedDecisionRead,
  loadPersistedThreadReadAt,
  subscribeSidebarReadState,
} from "./sidebar-sync";
import { messages } from "./translations";
import { ensureWebButterflyStyles } from "./web";

function parseHexRgb(color: string): [number, number, number] | null {
  const m = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const h = m[1]!;
  if (h.length === 3) {
    return [
      Number.parseInt(h[0]! + h[0]!, 16),
      Number.parseInt(h[1]! + h[1]!, 16),
      Number.parseInt(h[2]! + h[2]!, 16),
    ];
  }
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

function isDarkColor(color: string): boolean {
  const rgb = parseHexRgb(color);
  if (!rgb) return true;
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 < 0.5;
}

function withAlpha(color: string, alpha: number): string {
  const rgb = parseHexRgb(color);
  if (!rgb) return color;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

interface TrackedAgentMeta {
  id: string;
  isCommander: boolean;
  isDispatchedWorker: boolean;
  isDelegatedChild: boolean;
  delegatedParentId: string | null;
  hasBackgroundWork: boolean;
  status: SidebarBotLiveStatus;
  updatedAtMs: number;
  archived: boolean;
}

interface SidebarStatusSummary {
  botStatus: SidebarBotLiveStatus;
  botUpdatedAtMs: number;
  runningWorkers: number;
  attentionWorkers: number;
  wsHydratedForBotHost: boolean;
  wsHydratedAllHosts: boolean;
}

interface HubSidebarSnapshot {
  botStatus: SidebarBotLiveStatus;
  runningWorkers: number;
  attentionWorkers: number;
  botChats: Array<{
    agentId: string;
    hasMessages?: boolean;
    lastMessageAt?: string | null;
    updatedAt: string;
  }>;
  pendingDecisions: PendingDecisionItem[];
}

const WS_RETRY_DELAYS_MS = [1_200, 3_000, 6_000, 10_000] as const;
const HUB_RECONCILE_INTERVAL_MS = 20_000;

function classifyAgentSnapshot(raw: unknown): TrackedAgentMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as {
    id?: unknown;
    archivedAt?: unknown;
    status?: unknown;
    requiresAttention?: unknown;
    attentionReason?: unknown;
    pendingPermissions?: readonly unknown[];
    backgroundWork?: { count?: unknown } | null;
    updatedAt?: unknown;
    labels?: Record<string, string>;
    parentAgentId?: unknown;
    internal?: unknown;
  };
  if (typeof a.id !== "string" || !a.id) return null;
  const isDelegatedChild = isDelegatedSubagent(a);
  const delegatedParentId = isDelegatedChild ? getDelegatedParentAgentId(a) : null;

  const labels = a.labels ?? {};
  // Silent background Housekeeper runs completely invisibly — never counted as Commander or Worker.
  if (labels[BOT_ROLE_LABEL] === BOT_ROLE_HOUSEKEEPER) return null;
  const isCommander = !isDelegatedChild && labels[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER;
  // Unified ownership: count ALL active non-commander, non-subagent sessions when running
  // or waiting for approval so the sidebar reflects full reality across all hosts.
  const isDispatchedWorker = !isCommander && !isDelegatedChild;
  const bgCount =
    a.backgroundWork && typeof a.backgroundWork.count === "number" ? a.backgroundWork.count : 0;
  const hasBackgroundWork = bgCount > 0;

  const archived = Boolean(a.archivedAt);
  const status = classifySidebarAgentStatus(a);
  const updatedAtMs = typeof a.updatedAt === "string" ? Date.parse(a.updatedAt) || 0 : 0;

  return {
    id: a.id,
    isCommander,
    isDispatchedWorker,
    isDelegatedChild,
    delegatedParentId,
    hasBackgroundWork,
    status,
    updatedAtMs,
    archived,
  };
}

function SidebarButterflyEmblem({
  flapping,
  color,
  size = 19,
}: {
  flapping: boolean;
  color: string;
  size?: number;
}) {
  const flapAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (Platform.OS === "web") {
      if (flapping) ensureWebButterflyStyles();
      return;
    }
    if (!flapping) {
      flapAnim.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(flapAnim, {
          toValue: 1,
          duration: 380,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(flapAnim, {
          toValue: 0,
          duration: 380,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
      flapAnim.setValue(0);
    };
  }, [flapAnim, flapping]);

  if (Platform.OS === "web") {
    return (
      <View
        testID={flapping ? "op-butterfly-flap" : "op-butterfly-rest"}
        style={{
          width: size,
          height: size,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <Icon icon={PASEO_BUTTERFLY_ICON} size={size} color={color} />
      </View>
    );
  }

  return (
    <Animated.View
      testID={flapping ? "op-butterfly-flap" : "op-butterfly-rest"}
      style={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        transform: [
          {
            scaleX: flapAnim.interpolate({
              inputRange: [0, 1],
              outputRange: [1, 0.72],
            }),
          },
          {
            scaleY: flapAnim.interpolate({
              inputRange: [0, 1],
              outputRange: [1, 1.07],
            }),
          },
          {
            rotate: flapAnim.interpolate({
              inputRange: [0, 1],
              outputRange: ["0deg", "-7deg"],
            }),
          },
          {
            translateY: flapAnim.interpolate({
              inputRange: [0, 1],
              outputRange: [0, -1.2],
            }),
          },
        ],
      }}
    >
      <Icon icon={PASEO_BUTTERFLY_ICON} size={size} color={color} />
    </Animated.View>
  );
}

export function PersonalBotSidebarItem({
  host,
  theme,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(personalBotSettings);
  const hosts = useHosts();
  const registerAppHosts = useRpc(registerAppHostsRpc);
  const fetchHubState = useRpc(getHubStateRpc);
  const isActive = currentScreen?.screenId === PERSONAL_BOT_HUB_SCREEN_ID;

  const hostsSignature = useMemo(
    () => hosts.map((h) => `${h.serverId}:${h.label}:${h.status}`).join("|"),
    [hosts],
  );

  // Only include hosts that are genuinely `"online"` so connecting -> online transitions
  // reliably re-run our background-workspace WS subscription instead of freezing forever!
  const onlineHostIdsKey = useMemo(
    () => resolveSidebarOnlineHostIds(host?.id, hosts).join("|"),
    [host?.id, hosts],
  );

  // Continuously publish all app-connected hosts to this commander daemon so one Bot manages all hosts.
  useEffect(() => {
    void registerAppHosts({
      hosts: hosts.map((h) => ({
        serverId: h.serverId,
        label: h.label,
        status: h.status,
      })),
    }).catch(() => undefined);
  }, [hostsSignature, registerAppHosts]);

  const [summary, setSummary] = useState<SidebarStatusSummary>({
    botStatus: "idle",
    botUpdatedAtMs: 0,
    runningWorkers: 0,
    attentionWorkers: 0,
    wsHydratedForBotHost: false,
    wsHydratedAllHosts: false,
  });
  const [hubSnapshot, setHubSnapshot] = useState<HubSidebarSnapshot | null>(null);
  const [hasLiveUnread, setHasLiveUnread] = useState(false);
  const [readStateVersion, setReadStateVersion] = useState(0);

  const seenUpdatedAtRef = useRef<number | null>(null);
  const prevBotStatusRef = useRef<SidebarBotLiveStatus>("idle");
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  // Listen to immediate read/unread mutations from HubScreen & BotChatView
  useEffect(() => {
    return subscribeSidebarReadState(() => {
      setReadStateVersion((v) => v + 1);
    });
  }, []);

  // Authoritative server reconciliation: fetches pending decisions, thread timestamps,
  // and fallback commander/worker counts so the sidebar never stalls even if WS lags
  // or getPaseoClient is unavailable on mobile.
  const refreshHubSnapshot = useCallback(() => {
    void fetchHubState({})
      .then((res) => {
        let anyRun = false;
        let anyNeeds = false;
        let anyFail = false;
        const botChats = (res.botChats ?? []).map((th) => {
          const st = classifySidebarAgentStatus({ status: th.status });
          if (st === "running") anyRun = true;
          else if (st === "needs_input") anyNeeds = true;
          else if (st === "failed") anyFail = true;
          return {
            agentId: th.agentId,
            hasMessages: th.hasMessages,
            lastMessageAt: th.lastMessageAt ?? null,
            updatedAt: th.updatedAt,
          };
        });
        const hubBotStatus: SidebarBotLiveStatus = anyRun
          ? "running"
          : anyNeeds
            ? "needs_input"
            : anyFail
              ? "failed"
              : "idle";
        const nextSnap: HubSidebarSnapshot = {
          botStatus: hubBotStatus,
          runningWorkers: res.summary?.running ?? 0,
          attentionWorkers: res.summary?.attention ?? 0,
          botChats,
          pendingDecisions: res.pendingDecisions ?? [],
        };
        setHubSnapshot((prev) => {
          if (prev && JSON.stringify(prev) === JSON.stringify(nextSnap)) return prev;
          return nextSnap;
        });
      })
      .catch(() => undefined);
  }, [fetchHubState]);

  useEffect(() => {
    refreshHubSnapshot();
  }, [onlineHostIdsKey, isActive, refreshHubSnapshot]);

  useEffect(() => {
    const timer = setInterval(() => {
      refreshHubSnapshot();
    }, HUB_RECONCILE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refreshHubSnapshot]);

  const prevBotStatusForSyncRef = useRef<SidebarBotLiveStatus>("idle");
  const prevBotUpdatedForSyncRef = useRef<number>(0);
  useEffect(() => {
    const prevStatus = prevBotStatusForSyncRef.current;
    const prevUpdated = prevBotUpdatedForSyncRef.current;
    prevBotStatusForSyncRef.current = summary.botStatus;
    prevBotUpdatedForSyncRef.current = summary.botUpdatedAtMs;
    const turnFinished = prevStatus === "running" && summary.botStatus !== "running";
    const updatedAdvanced = prevUpdated > 0 && summary.botUpdatedAtMs > prevUpdated;
    if (turnFinished || updatedAdvanced) {
      refreshHubSnapshot();
    }
  }, [refreshHubSnapshot, summary.botStatus, summary.botUpdatedAtMs]);

  // Clear ephemeral live-unread flag as soon as the user opens Vesper
  useEffect(() => {
    if (isActive) {
      setHasLiveUnread(false);
      if (summary.botUpdatedAtMs > 0) {
        seenUpdatedAtRef.current = Math.max(
          seenUpdatedAtRef.current ?? 0,
          summary.botUpdatedAtMs,
        );
      }
    }
  }, [isActive, summary.botUpdatedAtMs]);

  // Subscribe in real time to commander bot (background workspace) + active sessions across genuinely-online hosts
  useEffect(() => {
    const hostIds = onlineHostIdsKey ? onlineHostIdsKey.split("|").filter(Boolean) : [];
    if (hostIds.length === 0) return;

    let disposed = false;
    const byHost = new Map<string, Map<string, TrackedAgentMeta>>();
    const hydratedHosts = new Set<string>();
    const cleanups: Array<() => void> = [];

    const recompute = () => {
      if (disposed) return;

      let anyCommanderRunning = false;
      let anyCommanderNeedsInput = false;
      let anyCommanderFailed = false;
      let latestCommanderUpdatedAtMs = 0;
      let runningWorkers = 0;
      let attentionWorkers = 0;

      for (const [serverId, map] of byHost.entries()) {
        // Track parents that currently have active delegated subagents on the same host
        const parentsWithRunningChild = new Set<string>();
        for (const item of map.values()) {
          if (item.archived) continue;
          if (item.isDelegatedChild && item.delegatedParentId && item.status === "running") {
            parentsWithRunningChild.add(item.delegatedParentId);
          }
        }

        for (const item of map.values()) {
          if (item.archived) continue;
          if (item.isCommander && serverId === host?.id) {
            if (item.status === "running") anyCommanderRunning = true;
            else if (item.status === "needs_input") anyCommanderNeedsInput = true;
            else if (item.status === "failed") anyCommanderFailed = true;
            if (item.updatedAtMs > latestCommanderUpdatedAtMs) {
              latestCommanderUpdatedAtMs = item.updatedAtMs;
            }
          }
          if (item.isDispatchedWorker) {
            const effectivelyRunning =
              item.status === "running" ||
              (item.status !== "failed" &&
                (item.hasBackgroundWork || parentsWithRunningChild.has(item.id)));
            if (item.status === "needs_input") attentionWorkers += 1;
            else if (effectivelyRunning) runningWorkers += 1;
          }
        }
      }

      const nextStatus: SidebarBotLiveStatus = anyCommanderRunning
        ? "running"
        : anyCommanderNeedsInput
          ? "needs_input"
          : anyCommanderFailed
            ? "failed"
            : "idle";
      const nextUpdatedAtMs = latestCommanderUpdatedAtMs;
      const wsHydratedForBotHost = Boolean(host?.id && hydratedHosts.has(host.id));
      const wsHydratedAllHosts = hostIds.every((id) => hydratedHosts.has(id));

      if (seenUpdatedAtRef.current === null && nextUpdatedAtMs > 0) {
        // Initialize baseline on first hydration so cold launch does not show a stale ephemeral dot
        seenUpdatedAtRef.current = nextUpdatedAtMs;
      } else if (nextUpdatedAtMs > 0) {
        const finishedTurnAway =
          !isActiveRef.current &&
          prevBotStatusRef.current === "running" &&
          nextStatus === "idle";
        const newerActivityAway =
          !isActiveRef.current &&
          seenUpdatedAtRef.current !== null &&
          nextUpdatedAtMs > seenUpdatedAtRef.current &&
          nextStatus !== "running";

        if (isActiveRef.current) {
          seenUpdatedAtRef.current = Math.max(seenUpdatedAtRef.current ?? 0, nextUpdatedAtMs);
          setHasLiveUnread(false);
        } else if (finishedTurnAway || newerActivityAway) {
          setHasLiveUnread(true);
        }
      }

      prevBotStatusRef.current = nextStatus;
      setSummary((prev) => {
        if (
          prev.botStatus === nextStatus &&
          prev.botUpdatedAtMs === nextUpdatedAtMs &&
          prev.runningWorkers === runningWorkers &&
          prev.attentionWorkers === attentionWorkers &&
          prev.wsHydratedForBotHost === wsHydratedForBotHost &&
          prev.wsHydratedAllHosts === wsHydratedAllHosts
        ) {
          return prev;
        }
        return {
          botStatus: nextStatus,
          botUpdatedAtMs: nextUpdatedAtMs,
          runningWorkers,
          attentionWorkers,
          wsHydratedForBotHost,
          wsHydratedAllHosts,
        };
      });
    };

    for (const serverId of hostIds) {
      const hostAgents = new Map<string, TrackedAgentMeta>();
      byHost.set(serverId, hostAgents);

      try {
        const api = getPaseoClient(serverId);

        const unsub = api.agents.subscribe((update) => {
          if (disposed) return;
          hydratedHosts.add(serverId);
          if (update.kind === "remove") {
            hostAgents.delete(update.agentId);
          } else if (update.kind === "upsert" && update.agent) {
            const parsed = classifyAgentSnapshot(update.agent);
            if (parsed) {
              hostAgents.set(parsed.id, parsed);
            } else {
              hostAgents.delete(update.agent.id);
            }
          }
          recompute();
        });
        cleanups.push(unsub);

        let released = false;
        let releaseSub: (() => void) | null = null;
        let retryTimer: ReturnType<typeof setTimeout> | null = null;
        cleanups.push(() => {
          released = true;
          if (retryTimer) clearTimeout(retryTimer);
          releaseSub?.();
        });

        const hydrateHost = (attempt: number, includeBackground: boolean) => {
          if (disposed || released) return;
          void api.agents
            .list({
              scope: "active",
              ...(includeBackground ? { includeBackground: true } : {}),
              subscribe: {},
            })
            .then((res) => {
              if (disposed || released) {
                void res.subscription?.release();
                return;
              }
              if (res.subscription) {
                releaseSub = () => {
                  void res.subscription?.release();
                };
              }
              hydratedHosts.add(serverId);
              hostAgents.clear();
              for (const entry of res.entries) {
                const parsed = classifyAgentSnapshot(entry.agent);
                if (parsed) hostAgents.set(parsed.id, parsed);
              }
              recompute();
            })
            .catch((err) => {
              if (disposed || released) return;
              const msg = err instanceof Error ? err.message : String(err ?? "");
              const isNonBotHost = serverId !== host?.id;
              // On older non-bot hosts without backgroundWorkspaces, retry immediately without includeBackground
              if (includeBackground && isNonBotHost && /background workspace/i.test(msg)) {
                hydrateHost(attempt, false);
                return;
              }
              const delay = WS_RETRY_DELAYS_MS[attempt];
              if (delay !== undefined) {
                retryTimer = setTimeout(() => {
                  hydrateHost(attempt + 1, includeBackground);
                }, delay);
              }
            });
        };

        hydrateHost(0, true);
      } catch {
        // Host may not be ready or older mobile client lacks getPaseoClient
      }
    }

    return () => {
      disposed = true;
      for (const fn of cleanups) {
        try {
          fn();
        } catch {
          // ignore cleanup errors
        }
      }
    };
  }, [host?.id, onlineHostIdsKey]);

  const openHub = useCallback(() => {
    setHasLiveUnread(false);
    if (summary.botUpdatedAtMs > 0) {
      seenUpdatedAtRef.current = Math.max(
        seenUpdatedAtRef.current ?? 0,
        summary.botUpdatedAtMs,
      );
    }
    openScreen({ screenId: PERSONAL_BOT_HUB_SCREEN_ID });
  }, [openScreen, summary.botUpdatedAtMs]);

  const label =
    settings.status === "ready" && settings.values.botName.trim()
      ? settings.values.botName.trim()
      : t("sidebarTitle");

  const dark = useMemo(
    () => isDarkColor(theme.colors.surface0 || theme.colors.surface1),
    [theme.colors.surface0, theme.colors.surface1],
  );
  const [hovered, setHovered] = useState(false);

  // Merge real-time WS state with authoritative server hub snapshot fallback
  const botStatus: SidebarBotLiveStatus = summary.wsHydratedForBotHost
    ? summary.botStatus
    : (hubSnapshot?.botStatus ?? summary.botStatus);
  const runningWorkers = summary.wsHydratedAllHosts
    ? summary.runningWorkers
    : Math.max(summary.runningWorkers, hubSnapshot?.runningWorkers ?? 0);
  const attentionWorkers = summary.wsHydratedAllHosts
    ? summary.attentionWorkers
    : Math.max(summary.attentionWorkers, hubSnapshot?.attentionWorkers ?? 0);

  const { unreadDecisionsCount, unreadThreadsCount } = useMemo(() => {
    void readStateVersion;
    const decisionReadMap = loadPersistedDecisionRead();
    const threadReadAtMap = loadPersistedThreadReadAt();
    const liveUnreadKeys = getLiveUnreadDecisionKeys();
    return {
      unreadDecisionsCount: countUnreadPendingDecisions({
        pendingDecisions: hubSnapshot?.pendingDecisions ?? [],
        decisionReadMap,
        liveUnreadKeys,
      }),
      unreadThreadsCount: countUnreadCommanderThreads(
        hubSnapshot?.botChats ?? [],
        threadReadAtMap,
      ),
    };
  }, [hubSnapshot?.botChats, hubSnapshot?.pendingDecisions, readStateVersion]);

  const botIsWorking = botStatus === "running";
  const botNeedsInput = botStatus === "needs_input";
  const botFailed = botStatus === "failed";
  const hasAnyUnread = !isActive && (hasLiveUnread || unreadThreadsCount > 0);
  const hasPendingDecisions = unreadDecisionsCount > 0;
  const totalAttention =
    (botNeedsInput ? 1 : 0) + unreadDecisionsCount + attentionWorkers;

  useEffect(() => {
    if (Platform.OS === "web" && (botIsWorking || runningWorkers > 0)) {
      ensureWebButterflyStyles();
    }
  }, [botIsWorking, runningWorkers]);

  // Keep Vesper's own state crystal-clear and distinct from background workers:
  // - ONLY flap the butterfly when Vesper itself is actively thinking/responding.
  // - Surface pending decisions ("待拍板"), unread updates ("有新汇报"), worker attention,
  //   and running workers directly without misleading "待命 · " prefixes.
  const statusDisplay = useMemo(() => {
    if (botIsWorking) {
      return {
        text:
          runningWorkers > 0
            ? `${t("sidebarThinking")} · ${runningWorkers} ${t("sidebarWorkersActiveSuffix")}`
            : t("sidebarThinking"),
        color: theme.colors.accent,
        accented: true,
      };
    }
    if (botNeedsInput) {
      return {
        text: t("sidebarNeedsInput"),
        color: theme.colors.statusWarning,
        accented: true,
      };
    }
    if (botFailed) {
      return {
        text: t("sidebarFailed"),
        color: theme.colors.statusDanger,
        accented: true,
      };
    }
    if (hasPendingDecisions) {
      return {
        text:
          runningWorkers > 0
            ? `${unreadDecisionsCount} ${t("sidebarPendingDecisionSuffix")} · ${runningWorkers} ${t("sidebarWorkersActiveSuffix")}`
            : `${unreadDecisionsCount} ${t("sidebarPendingDecisionSuffix")}`,
        color: theme.colors.statusWarning,
        accented: true,
      };
    }
    if (hasAnyUnread) {
      return {
        text:
          runningWorkers > 0
            ? `${t("sidebarUnread")} · ${runningWorkers} ${t("sidebarWorkersActiveSuffix")}`
            : t("sidebarUnread"),
        color: theme.colors.accent,
        accented: true,
      };
    }
    if (attentionWorkers > 0) {
      return {
        text:
          runningWorkers > 0
            ? `${attentionWorkers} ${t("sidebarAttentionSuffix")} · ${runningWorkers} ${t("sidebarWorkersActiveSuffix")}`
            : `${attentionWorkers} ${t("sidebarAttentionSuffix")}`,
        color: theme.colors.statusWarning,
        accented: true,
      };
    }
    if (runningWorkers > 0) {
      return {
        text: `${runningWorkers} ${t("sidebarWorkersActiveSuffix")}`,
        color: theme.colors.accent,
        accented: false,
      };
    }
    return {
      text: t("sidebarStandby"),
      color: theme.colors.foregroundMuted,
      accented: false,
    };
  }, [
    attentionWorkers,
    botFailed,
    botIsWorking,
    botNeedsInput,
    hasAnyUnread,
    hasPendingDecisions,
    runningWorkers,
    t,
    theme.colors.accent,
    theme.colors.foregroundMuted,
    theme.colors.statusDanger,
    theme.colors.statusWarning,
    unreadDecisionsCount,
  ]);

  const cardBg = isActive
    ? withAlpha(theme.colors.accent, dark ? 0.16 : 0.12)
    : hovered
      ? dark
        ? "rgba(255, 255, 255, 0.065)"
        : "rgba(15, 23, 42, 0.05)"
      : dark
        ? "rgba(255, 255, 255, 0.036)"
        : "rgba(15, 23, 42, 0.028)";

  const cardBorder = isActive
    ? withAlpha(theme.colors.accent, dark ? 0.45 : 0.36)
    : botIsWorking || hasAnyUnread
      ? withAlpha(theme.colors.accent, dark ? 0.3 : 0.24)
      : botNeedsInput || hasPendingDecisions || attentionWorkers > 0
        ? withAlpha(theme.colors.statusWarning, dark ? 0.32 : 0.26)
        : botFailed
          ? withAlpha(theme.colors.statusDanger, dark ? 0.32 : 0.26)
          : hovered
            ? dark
              ? "rgba(255, 255, 255, 0.13)"
              : "rgba(15, 23, 42, 0.12)"
            : dark
              ? "rgba(255, 255, 255, 0.075)"
              : "rgba(15, 23, 42, 0.075)";

  const emblemBg =
    isActive || botIsWorking || hasAnyUnread
      ? withAlpha(theme.colors.accent, dark ? 0.22 : 0.15)
      : botNeedsInput || hasPendingDecisions
        ? withAlpha(theme.colors.statusWarning, dark ? 0.18 : 0.13)
        : dark
          ? "rgba(255, 255, 255, 0.06)"
          : "rgba(15, 23, 42, 0.055)";

  const emblemBorder =
    isActive || botIsWorking || hasAnyUnread
      ? withAlpha(theme.colors.accent, dark ? 0.42 : 0.3)
      : botNeedsInput || hasPendingDecisions
        ? withAlpha(theme.colors.statusWarning, dark ? 0.36 : 0.28)
        : dark
          ? "rgba(255, 255, 255, 0.09)"
          : "rgba(15, 23, 42, 0.08)";

  const emblemIconColor =
    isActive || botIsWorking || hasAnyUnread
      ? theme.colors.accent
      : botNeedsInput || hasPendingDecisions
        ? theme.colors.statusWarning
        : theme.colors.foreground;

  return (
    <View style={{ paddingHorizontal: 2, paddingVertical: 2 }}>
      <Pressable
        onPress={openHub}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        accessibilityRole="button"
        accessibilityLabel={`${label} · ${statusDisplay.text}`}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          minHeight: 54,
          paddingHorizontal: 10,
          paddingVertical: 9,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: cardBorder,
          backgroundColor: pressed
            ? withAlpha(theme.colors.accent, dark ? 0.2 : 0.14)
            : cardBg,
          position: "relative",
          overflow: "hidden",
          ...(Platform.OS === "web"
            ? ({
                transitionProperty: "background-color, border-color, box-shadow",
                transitionDuration: "140ms",
                boxShadow: isActive
                  ? `0 2px 10px ${withAlpha(theme.colors.accent, dark ? 0.16 : 0.12)}, inset 0 1px 0 rgba(255,255,255,${dark ? 0.08 : 0.5})`
                  : dark
                    ? "inset 0 1px 0 rgba(255,255,255,0.045)"
                    : "0 1px 3px rgba(15,23,42,0.04), inset 0 1px 0 rgba(255,255,255,0.7)",
              } as Record<string, unknown>)
            : {}),
        })}
      >
        {isActive ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              left: 0,
              top: 10,
              bottom: 10,
              width: 3,
              borderTopRightRadius: 3,
              borderBottomRightRadius: 3,
              backgroundColor: theme.colors.accent,
            }}
          />
        ) : null}

        <View
          style={{
            width: 34,
            height: 34,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: emblemBorder,
            backgroundColor: emblemBg,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            ...(Platform.OS === "web" && botIsWorking
              ? ({
                  boxShadow: `0 0 12px ${withAlpha(theme.colors.accent, dark ? 0.34 : 0.24)}`,
                } as Record<string, unknown>)
              : {}),
          }}
        >
          <SidebarButterflyEmblem
            flapping={botIsWorking}
            size={19}
            color={emblemIconColor}
          />
        </View>

        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            numberOfLines={1}
            style={{
              color: theme.colors.foreground,
              fontSize: 13.5,
              fontWeight: "600",
              letterSpacing: -0.15,
              lineHeight: 17,
            }}
          >
            {label}
          </Text>
          <Text
            numberOfLines={1}
            style={{
              color: statusDisplay.color,
              fontSize: 11.5,
              fontWeight: statusDisplay.accented ? "500" : "400",
              lineHeight: 15,
              fontVariant: ["tabular-nums"],
            }}
          >
            {statusDisplay.text}
          </Text>
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            paddingLeft: 2,
          }}
        >
          {botNeedsInput || hasPendingDecisions || attentionWorkers > 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                paddingHorizontal: totalAttention > 1 ? 6 : 0,
                paddingVertical: totalAttention > 1 ? 2 : 0,
                borderRadius: 999,
                backgroundColor:
                  totalAttention > 1
                    ? withAlpha(theme.colors.statusWarning, dark ? 0.16 : 0.12)
                    : "transparent",
              }}
            >
              <Icon
                name="AlertCircle"
                size={14}
                color={theme.colors.statusWarning}
              />
              {totalAttention > 1 ? (
                <Text
                  style={{
                    color: theme.colors.statusWarning,
                    fontSize: 10.5,
                    fontWeight: "600",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {totalAttention}
                </Text>
              ) : null}
            </View>
          ) : botFailed ? (
            <View
              style={{
                width: 7.5,
                height: 7.5,
                borderRadius: 999,
                backgroundColor: theme.colors.statusDanger,
              }}
            />
          ) : hasAnyUnread ? (
            <View
              style={{
                width: 7.5,
                height: 7.5,
                borderRadius: 999,
                backgroundColor: theme.colors.accent,
              }}
            />
          ) : runningWorkers > 0 ? (
            <View
              style={{
                width: 14,
                height: 14,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {Platform.OS === "web" ? (
                <View
                  testID="pb-live-radar-ring"
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    width: 12,
                    height: 12,
                    borderRadius: 999,
                    borderWidth: 1.5,
                    borderColor: withAlpha(theme.colors.accent, 0.55),
                  }}
                />
              ) : null}
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  backgroundColor: theme.colors.accent,
                }}
              />
            </View>
          ) : (
            <Icon
              name="ChevronRight"
              size={14}
              color={withAlpha(theme.colors.foregroundMuted, 0.72)}
            />
          )}
        </View>
      </Pressable>
    </View>
  );
}
