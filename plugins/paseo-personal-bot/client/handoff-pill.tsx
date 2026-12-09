import {
  getPaseoClient,
  type PluginComposerPillItemProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { ComposerPill, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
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
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    try {
      const api = getPaseoClient(host.id);
      void api.agents
        .ref(agentId)
        .refresh()
        .then((res) => {
          if (cancelled) return;
          const a = res?.agent;
          const isCommander =
            Boolean(a?.background) || a?.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER;
          setMeta({
            isCommander,
            title: a?.title ?? undefined,
            provider: a?.model ? `${a.provider}/${a.model}` : a?.provider ?? undefined,
          });
        })
        .catch(() => {
          if (!cancelled) setMeta({ isCommander: false });
        });
    } catch {
      setMeta({ isCommander: false });
    }
    return () => {
      cancelled = true;
    };
  }, [agentId, host.id]);

  useEffect(() => {
    const bridge = getPersonalBotHandoffBridge();
    if (!bridge) return;
    const sync = () => {
      setManaged(bridge.isManaged(host.id, agentId));
    };
    sync();
    return bridge.subscribe(sync);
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
            res.mode === "watching_live" ? t("handoffWatchingToast") : t("handoffSyncedToast"),
          );
        } else {
          toast.show(res.error || t("handoffFailedToast"));
        }
      }
    } finally {
      setBusy(false);
    }
  }, [agentId, busy, host.id, host.label, managed, meta?.provider, meta?.title, t, toast, workspaceId]);

  if (meta?.isCommander) return null;

  return (
    <ComposerPill
      icon={managed ? "Check" : PASEO_BUTTERFLY_ICON}
      label={
        busy
          ? t("handoffPillBusy")
          : managed
            ? t("handoffPillManaged")
            : t("handoffPillUnmanaged")
      }
      title={managed ? t("handoffPillManaged") : t("handoffPillUnmanaged")}
      disabled={busy}
      onPress={handlePress}
    />
  );
}
