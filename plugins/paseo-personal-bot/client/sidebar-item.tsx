import {
  getPaseoClient,
  type PluginSidebarItemProps,
  useHosts,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, Platform, Pressable, Text, View } from "react-native";
import {
  BOT_DISPATCHED_BY_LABEL,
  BOT_ROLE_COMMANDER,
  BOT_ROLE_LABEL,
  getHubStateRpc,
  PERSONAL_BOT_HUB_SCREEN_ID,
  personalBotSettings,
  registerAppHostsRpc,
} from "../shared/contracts";
import { PASEO_BUTTERFLY_ICON } from "./butterfly-icon";
import { messages } from "./translations";

type BotLiveStatus = "idle" | "running" | "needs_input" | "failed";

interface TrackedAgentMeta {
  id: string;
  isCommander: boolean;
  isDispatchedWorker: boolean;
  status: BotLiveStatus;
  updatedAtMs: number;
  archived: boolean;
}

interface SidebarStatusSummary {
  botStatus: BotLiveStatus;
  botUpdatedAtMs: number;
  runningWorkers: number;
  attentionWorkers: number;
}

function classifyAgentSnapshot(
  raw: unknown,
  serverId: string,
  trackedWorkerKeys: ReadonlySet<string>,
): TrackedAgentMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as {
    id?: unknown;
    archivedAt?: unknown;
    status?: unknown;
    requiresAttention?: unknown;
    attentionReason?: unknown;
    pendingPermissions?: readonly unknown[];
    updatedAt?: unknown;
    labels?: Record<string, string>;
  };
  if (typeof a.id !== "string" || !a.id) return null;

  const labels = a.labels ?? {};
  const isCommander = labels[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER;
  // Unified ownership: count ALL active non-commander sessions (Bot-dispatched, user-created,
  // or CLI-imported) when running or waiting for approval so the sidebar reflects full reality.
  const isDispatchedWorker = !isCommander;

  const archived = Boolean(a.archivedAt);
  const pendingCount = Array.isArray(a.pendingPermissions) ? a.pendingPermissions.length : 0;
  let status: BotLiveStatus = "idle";
  if (pendingCount > 0 || (Boolean(a.requiresAttention) && a.attentionReason === "permission")) {
    status = "needs_input";
  } else if (a.status === "running" || a.status === "initializing") {
    status = "running";
  } else if (a.status === "error") {
    status = "failed";
  }

  const updatedAtMs = typeof a.updatedAt === "string" ? Date.parse(a.updatedAt) || 0 : 0;
  return {
    id: a.id,
    isCommander,
    isDispatchedWorker,
    status,
    updatedAtMs,
    archived,
  };
}

function BotStatusSpinner({
  color,
  trackColor,
}: {
  color: string;
  trackColor: string;
}) {
  const spin = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    spin.setValue(0);
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 900,
        easing: Easing.linear,
        useNativeDriver: Platform.OS !== "web",
      }),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [spin]);

  const rotate = spin.interpolate({
    inputRange: [0, 1],
    outputRange: ["0deg", "360deg"],
  });

  return (
    <Animated.View
      style={{
        width: 13,
        height: 13,
        borderRadius: 999,
        borderWidth: 1.75,
        borderColor: trackColor,
        borderTopColor: color,
        borderRightColor: color,
        transform: [{ rotate }],
      }}
    />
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
  const [trackedWorkerKeysSig, setTrackedWorkerKeysSig] = useState("");
  const trackedWorkerKeys = useMemo(
    () => new Set(trackedWorkerKeysSig ? trackedWorkerKeysSig.split("|").filter(Boolean) : []),
    [trackedWorkerKeysSig],
  );

  const hostsSignature = useMemo(
    () => hosts.map((h) => `${h.serverId}:${h.label}:${h.status}`).join("|"),
    [hosts],
  );

  const onlineHostIdsKey = useMemo(() => {
    const ids = new Set<string>();
    if (host?.id) ids.add(host.id);
    for (const h of hosts) {
      if (h.status === "online" && h.serverId) {
        ids.add(h.serverId);
      }
    }
    return Array.from(ids).sort().join("|");
  }, [host?.id, hosts]);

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
  });
  const [hasUnread, setHasUnread] = useState(false);

  const seenUpdatedAtRef = useRef<number | null>(null);
  const prevBotStatusRef = useRef<BotLiveStatus>("idle");
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  // Keep tracked-worker keys (including Bot-messaged pre-existing agents without BOT_DISPATCHED_BY_LABEL)
  // synced on mount and after commander turns finish.
  const refreshTrackedKeys = useCallback(() => {
    void fetchHubState({})
      .then((res) => {
        const nextSig = (res.dispatchedWorkers ?? [])
          .map((w) => `${w.hostId}:${w.agentId}`)
          .sort()
          .join("|");
        setTrackedWorkerKeysSig((prev) => (prev === nextSig ? prev : nextSig));
      })
      .catch(() => undefined);
  }, [fetchHubState]);

  useEffect(() => {
    refreshTrackedKeys();
  }, [onlineHostIdsKey, refreshTrackedKeys]);

  const prevBotStatusForTrackedRef = useRef<BotLiveStatus>("idle");
  useEffect(() => {
    const prev = prevBotStatusForTrackedRef.current;
    prevBotStatusForTrackedRef.current = summary.botStatus;
    if (prev === "running" && summary.botStatus !== "running") {
      refreshTrackedKeys();
    }
  }, [refreshTrackedKeys, summary.botStatus]);

  // Clear unread badge as soon as the user opens Personal Bot
  useEffect(() => {
    if (isActive) {
      setHasUnread(false);
      if (summary.botUpdatedAtMs > 0) {
        seenUpdatedAtRef.current = Math.max(
          seenUpdatedAtRef.current ?? 0,
          summary.botUpdatedAtMs,
        );
      }
    }
  }, [isActive, summary.botUpdatedAtMs]);

  // Subscribe in real time to commander bot (background workspace) + dispatched workers across online hosts
  useEffect(() => {
    const hostIds = onlineHostIdsKey ? onlineHostIdsKey.split("|").filter(Boolean) : [];
    if (hostIds.length === 0) return;

    let disposed = false;
    const byHost = new Map<string, Map<string, TrackedAgentMeta>>();
    const cleanups: Array<() => void> = [];

    const recompute = () => {
      if (disposed) return;

      let bestCommander: TrackedAgentMeta | null = null;
      let runningWorkers = 0;
      let attentionWorkers = 0;

      for (const [serverId, map] of byHost.entries()) {
        for (const item of map.values()) {
          if (item.archived) continue;
          if (item.isCommander && serverId === host?.id) {
            if (!bestCommander || item.updatedAtMs > bestCommander.updatedAtMs) {
              bestCommander = item;
            }
          }
          if (item.isDispatchedWorker) {
            if (item.status === "needs_input") attentionWorkers += 1;
            else if (item.status === "running") runningWorkers += 1;
          }
        }
      }

      const nextStatus: BotLiveStatus = bestCommander?.status ?? "idle";
      const nextUpdatedAtMs = bestCommander?.updatedAtMs ?? 0;

      if (seenUpdatedAtRef.current === null && nextUpdatedAtMs > 0) {
        // Initialize baseline on first hydration so cold launch does not show a stale unread dot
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
          setHasUnread(false);
        } else if (finishedTurnAway || newerActivityAway) {
          setHasUnread(true);
        }
      }

      prevBotStatusRef.current = nextStatus;
      setSummary((prev) => {
        if (
          prev.botStatus === nextStatus &&
          prev.botUpdatedAtMs === nextUpdatedAtMs &&
          prev.runningWorkers === runningWorkers &&
          prev.attentionWorkers === attentionWorkers
        ) {
          return prev;
        }
        return {
          botStatus: nextStatus,
          botUpdatedAtMs: nextUpdatedAtMs,
          runningWorkers,
          attentionWorkers,
        };
      });
    };

    for (const serverId of hostIds) {
      const hostAgents = new Map<string, TrackedAgentMeta>();
      byHost.set(serverId, hostAgents);

      try {
        const api = getPaseoClient(serverId);
        const isBotHost = serverId === host?.id;

        const unsub = api.agents.subscribe((update) => {
          if (disposed) return;
          if (update.kind === "remove") {
            hostAgents.delete(update.agentId);
          } else if (update.kind === "upsert" && update.agent) {
            const parsed = classifyAgentSnapshot(update.agent, serverId, trackedWorkerKeys);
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
        cleanups.push(() => {
          released = true;
          releaseSub?.();
        });

        void api.agents
          .list({
            scope: "active",
            ...(isBotHost ? { includeBackground: true } : {}),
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
            for (const entry of res.entries) {
              const parsed = classifyAgentSnapshot(entry.agent, serverId, trackedWorkerKeys);
              if (parsed) hostAgents.set(parsed.id, parsed);
            }
            recompute();
          })
          .catch(() => undefined);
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
  }, [host?.id, onlineHostIdsKey, trackedWorkerKeys]);

  const openHub = useCallback(() => {
    setHasUnread(false);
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

  const trailing = useMemo(() => {
    const { botStatus, runningWorkers, attentionWorkers } = summary;
    const totalAttention = (botStatus === "needs_input" ? 1 : 0) + attentionWorkers;

    let content: ReactNode = null;

    if (botStatus === "needs_input" || attentionWorkers > 0) {
      content = (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
          }}
        >
          <Icon
            name="AlertCircle"
            size={13.5}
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
      );
    } else if (botStatus === "running") {
      content = (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
          }}
        >
          <BotStatusSpinner
            color={theme.colors.accent}
            trackColor={theme.colors.border}
          />
          {runningWorkers > 0 ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 10.5,
                fontWeight: "500",
                fontVariant: ["tabular-nums"],
              }}
            >
              {runningWorkers}
            </Text>
          ) : null}
        </View>
      );
    } else if (botStatus === "failed") {
      content = (
        <View
          style={{
            width: 7,
            height: 7,
            borderRadius: 999,
            backgroundColor: theme.colors.statusDanger,
          }}
        />
      );
    } else if (hasUnread || runningWorkers > 0) {
      content = (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
          }}
        >
          {runningWorkers > 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 5.5,
                paddingVertical: 1.5,
                borderRadius: 999,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <View
                style={{
                  width: 5.5,
                  height: 5.5,
                  borderRadius: 999,
                  backgroundColor: theme.colors.accent,
                }}
              />
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 10.5,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {runningWorkers}
              </Text>
            </View>
          ) : null}
          {hasUnread ? (
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 999,
                backgroundColor: theme.colors.accent,
              }}
            />
          ) : null}
        </View>
      );
    }

    if (!content) return undefined;

    return (
      <Pressable
        onPress={openHub}
        hitSlop={6}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          paddingRight: 2,
        }}
      >
        {content}
      </Pressable>
    );
  }, [
    hasUnread,
    openHub,
    summary,
    theme.colors.accent,
    theme.colors.border,
    theme.colors.foregroundMuted,
    theme.colors.statusDanger,
    theme.colors.statusWarning,
    theme.colors.surface2,
  ]);

  return (
    <SidebarRow
      icon={PASEO_BUTTERFLY_ICON}
      label={label}
      active={isActive}
      trailing={trailing}
      onPress={openHub}
    />
  );
}
