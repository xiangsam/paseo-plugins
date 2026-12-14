import {
  getPaseoClient,
  type PluginChatFooterItemProps,
  type PluginComposerPillItemProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  BOT_ROLE_COMMANDER,
  BOT_ROLE_LABEL,
  PERSONAL_BOT_HUB_SCREEN_ID,
} from "../shared/contracts";
import { PASEO_BUTTERFLY_ICON } from "./butterfly-icon";
import { getPersonalBotHandoffBridge } from "./handoff-bridge";
import { messages } from "./translations";

interface AgentMetaSnapshot {
  isCommander: boolean;
  title?: string;
  provider?: string;
}

export function PersonalBotHandoffPill({
  host,
  workspaceId,
  agentId,
}: PluginComposerPillItemProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [meta, setMeta] = useState<AgentMetaSnapshot | null>(null);
  const [managed, setManaged] = useState<boolean>(() => {
    const b = getPersonalBotHandoffBridge();
    return b ? b.isManaged(host.id, agentId) : false;
  });
  const [botName, setBotName] = useState<string>(() => {
    const b = getPersonalBotHandoffBridge();
    return b?.botName || "Vesper";
  });
  const [busy, setBusy] = useState(false);
  const lastUpdatedAtRef = useRef<string | null>(null);
  const lastUserMessageAtRef = useRef<string | null>(null);

  useEffect(() => {
    const bridge = getPersonalBotHandoffBridge();
    if (!bridge) return;
    const sync = () => {
      setManaged(bridge.isManaged(host.id, agentId));
      if (bridge.botName) setBotName(bridge.botName);
    };
    sync();
    return bridge.subscribe(sync);
  }, [agentId, host.id]);

  // Real-time timeline + agent subscription: the instant the user sends a direct message in this
  // tab (timeline user_message event, status flip to running/initializing, or lastUserMessageAt
  // advance), immediately reconcile ownership with Vesper so the pill flips with ~0ms lag.
  useEffect(() => {
    let cancelled = false;
    let unsubAgent: (() => void) | null = null;
    let unsubTimeline: (() => void) | null = null;
    try {
      const api = getPaseoClient(host.id);
      const handle = api.agents.ref(agentId);
      const inspectLatestUser = async (): Promise<string | undefined> => {
        try {
          const tail = await handle.timeline.refetch({ direction: "tail", limit: 4 });
          const lastUser = [...(tail?.entries ?? [])]
            .reverse()
            .find(
              (e) =>
                e.item.type === "user_message" &&
                "text" in e.item &&
                typeof e.item.text === "string" &&
                e.item.text.trim(),
            );
          return lastUser && "text" in lastUser.item && typeof lastUser.item.text === "string"
            ? lastUser.item.text.trim()
            : undefined;
        } catch {
          return undefined;
        }
      };

      void handle
        .refresh()
        .then((res) => {
          if (cancelled) return;
          const a = res?.agent;
          const isCommander =
            Boolean(a?.background) || a?.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER;
          lastUpdatedAtRef.current = a?.updatedAt ?? null;
          lastUserMessageAtRef.current = a?.lastUserMessageAt ?? null;
          setMeta({
            isCommander,
            title: a?.title ?? undefined,
            provider: a?.model ? `${a.provider}/${a.model}` : a?.provider ?? undefined,
          });
        })
        .catch(() => {
          if (!cancelled) setMeta({ isCommander: false });
        });

      unsubTimeline = handle.timeline.subscribe((ev) => {
        if (cancelled) return;
        const inner = ev.event;
        if (
          inner.type === "timeline" &&
          inner.item.type === "user_message" &&
          "text" in inner.item &&
          typeof inner.item.text === "string"
        ) {
          const bridge = getPersonalBotHandoffBridge();
          if (bridge && bridge.isManaged(host.id, agentId)) {
            void bridge.syncOwnership({
              hostId: host.id,
              agentId,
              status: "running",
              latestUserMessage: inner.item.text.trim(),
            });
          }
        }
      });

      unsubAgent = api.agents.subscribe((update) => {
        if (cancelled) return;
        if (update.kind !== "upsert" || update.agent?.id !== agentId) return;
        const a = update.agent;
        const isCommander =
          Boolean(a.background) || a.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER;
        setMeta((prev) => ({
          isCommander,
          title: a.title ?? prev?.title,
          provider: a.model ? `${a.provider}/${a.model}` : a.provider ?? prev?.provider,
        }));
        if (isCommander) return;

        const bridge = getPersonalBotHandoffBridge();
        if (!bridge) return;

        const prevUpdatedAt = lastUpdatedAtRef.current;
        const nextUpdatedAt = a.updatedAt ?? null;
        lastUpdatedAtRef.current = nextUpdatedAt;

        const prevUserAt = lastUserMessageAtRef.current;
        const nextUserAt = a.lastUserMessageAt ?? null;
        lastUserMessageAtRef.current = nextUserAt;

        const isRunningNow = a.status === "running" || a.status === "initializing";
        const userMessageAdvanced = Boolean(nextUserAt && nextUserAt !== prevUserAt);
        if ((isRunningNow || userMessageAdvanced) && bridge.isManaged(host.id, agentId)) {
          void inspectLatestUser().then((latestUserMessage) => {
            if (cancelled) return;
            void bridge.syncOwnership({
              hostId: host.id,
              agentId,
              status: isRunningNow ? a.status : "running",
              latestUserMessage,
            });
          });
        } else if (nextUpdatedAt && nextUpdatedAt !== prevUpdatedAt) {
          void bridge.refresh();
        }
      });
    } catch {
      setMeta({ isCommander: false });
    }
    return () => {
      cancelled = true;
      try {
        unsubTimeline?.();
      } catch {
        // ignore
      }
      try {
        unsubAgent?.();
      } catch {
        // ignore
      }
    };
  }, [agentId, host.id]);

  const handlePress = useCallback(async () => {
    const bridge = getPersonalBotHandoffBridge();
    if (!bridge || busy) return;
    setBusy(true);
    try {
      if (managed) {
        const res = await bridge.release(host.id, agentId);
        if (res.ok) {
          setManaged(false);
          toast.show(t("handoffReleasedToast"));
        } else {
          toast.show(res.error || t("handoffFailedToast"));
        }
      } else {
        const res = await bridge.handOff({
          hostId: host.id,
          hostLabel: host.label,
          workspaceId,
          agentId,
          taskTitle: meta?.title,
          provider: meta?.provider,
        });
        if (res.ok) {
          setManaged(true);
          toast.show(
            (res.mode === "watching_live"
              ? t("handoffWatchingToast")
              : t("handoffSyncedToast")
            ).replace("Vesper", botName),
          );
        } else {
          toast.show(res.error || t("handoffFailedToast"));
        }
      }
    } finally {
      setBusy(false);
    }
  }, [agentId, botName, busy, host.id, host.label, managed, meta?.provider, meta?.title, t, toast, workspaceId]);

  if (meta?.isCommander) return null;

  const unmanagedLabel = t("handoffPillUnmanaged").replace("Vesper", botName);
  const managedLabel = t("handoffPillManaged").replace("Vesper", botName);

  return (
    <ComposerPill
      icon={managed ? "Check" : PASEO_BUTTERFLY_ICON}
      label={busy ? t("handoffPillBusy") : managed ? managedLabel : unmanagedLabel}
      title={managed ? managedLabel : unmanagedLabel}
      disabled={busy}
      onPress={handlePress}
    />
  );
}

function isDarkSurfaceHex(hex: string | undefined): boolean {
  if (!hex || !hex.startsWith("#")) return true;
  const raw = hex.slice(1);
  const full =
    raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw.slice(0, 6);
  if (full.length !== 6) return true;
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some((n) => Number.isNaN(n))) return true;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.55;
}

/**
 * Unobtrusive frosted-glass status strip below the composer (Paseo 0.21+ `addChatFooterItem`)
 * shown ONLY when the active local session is managed by Vesper. Offers one-click access to
 * Vesper Hub or releasing the session back to direct human control.
 */
export function PersonalBotHandoffFooter({
  host,
  agentId,
  theme,
  openScreen,
}: PluginChatFooterItemProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [managed, setManaged] = useState<boolean>(() => {
    const b = getPersonalBotHandoffBridge();
    return b ? b.isManaged(host.id, agentId) : false;
  });
  const [botName, setBotName] = useState<string>(() => {
    const b = getPersonalBotHandoffBridge();
    return b?.botName || "Vesper";
  });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const bridge = getPersonalBotHandoffBridge();
    if (!bridge) return;
    const sync = () => {
      setManaged(bridge.isManaged(host.id, agentId));
      if (bridge.botName) setBotName(bridge.botName);
    };
    sync();
    return bridge.subscribe(sync);
  }, [agentId, host.id]);

  const handleRelease = useCallback(async () => {
    const bridge = getPersonalBotHandoffBridge();
    if (!bridge || busy) return;
    setBusy(true);
    try {
      const res = await bridge.release(host.id, agentId);
      if (res.ok) {
        setManaged(false);
        toast.show(t("handoffReleasedToast"));
      } else {
        toast.show(res.error || t("handoffFailedToast"));
      }
    } finally {
      setBusy(false);
    }
  }, [agentId, busy, host.id, t, toast]);

  if (!managed) return null;

  const dark = isDarkSurfaceHex(theme.colors.surface0);
  const smFont = Math.min(13, Math.max(11, theme.fontSize?.sm ?? 12));
  const btnFont = Math.min(12, Math.max(10.5, smFont - 0.5));
  const webGlass =
    Platform.OS === "web"
      ? ({
          backdropFilter: "blur(20px) saturate(160%)",
          WebkitBackdropFilter: "blur(20px) saturate(160%)",
          boxShadow: dark
            ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.08)"
            : "inset 0 0.5px 0 rgba(255, 255, 255, 0.85)",
        } as Record<string, unknown>)
      : null;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        marginHorizontal: 12,
        marginTop: 4,
        marginBottom: 6,
        paddingHorizontal: 11,
        paddingVertical: 7,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: dark ? "rgba(255, 255, 255, 0.09)" : "rgba(15, 23, 42, 0.09)",
        backgroundColor: dark ? "rgba(24, 27, 36, 0.52)" : "rgba(255, 255, 255, 0.78)",
        ...(webGlass ?? {}),
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
        <Icon name="Sparkles" size={13} color={theme.colors.accent} />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color: theme.colors.foregroundMuted,
            fontSize: smFont,
            fontWeight: "500",
          }}
        >
          {t("handoffFooterManaged").replace("Vesper", botName)}
        </Text>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <Pressable
          onPress={() => openScreen({ screenId: PERSONAL_BOT_HUB_SCREEN_ID })}
          hitSlop={4}
          style={({ pressed }) => ({
            paddingHorizontal: 8,
            paddingVertical: 3.5,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: dark ? "rgba(255, 255, 255, 0.1)" : "rgba(15, 23, 42, 0.1)",
            backgroundColor: pressed
              ? theme.colors.surface2
              : dark
                ? "rgba(255, 255, 255, 0.05)"
                : "rgba(15, 23, 42, 0.04)",
          })}
        >
          <Text style={{ color: theme.colors.accent, fontSize: btnFont, fontWeight: "500" }}>
            {t("handoffFooterOpenVesper").replace("Vesper", botName)}
          </Text>
        </Pressable>

        <Pressable
          disabled={busy}
          onPress={() => {
            void handleRelease();
          }}
          hitSlop={4}
          style={({ pressed }) => ({
            paddingHorizontal: 8,
            paddingVertical: 3.5,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: dark ? "rgba(255, 255, 255, 0.1)" : "rgba(15, 23, 42, 0.1)",
            backgroundColor: pressed
              ? theme.colors.surface2
              : dark
                ? "rgba(255, 255, 255, 0.05)"
                : "rgba(15, 23, 42, 0.04)",
            opacity: busy ? 0.55 : 1,
          })}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: btnFont, fontWeight: "500" }}>
            {busy ? t("handoffPillBusy") : t("handoffFooterTakeOver")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
