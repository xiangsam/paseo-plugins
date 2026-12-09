import {
  getPaseoClient,
  type PluginComposerPillItemProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { ComposerPill, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { BOT_ROLE_COMMANDER, BOT_ROLE_LABEL } from "../shared/contracts";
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
