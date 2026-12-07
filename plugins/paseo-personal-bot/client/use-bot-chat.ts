import { getPaseoClient } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";

type PaseoApi = ReturnType<typeof getPaseoClient>;
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type TimelinePage = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;
export type BotChatEntry = TimelinePage["entries"][number];
export type BotChatAgentSnapshot = NonNullable<TimelinePage["agent"]>;

export interface BotChatState {
  entries: BotChatEntry[];
  agent: BotChatAgentSnapshot | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  stop: () => Promise<void>;
  respondPermission: (requestId: string, allow: boolean) => Promise<void>;
}

export function useBotChat(
  hostId: string | null,
  agentId: string | null,
): BotChatState {
  const [entries, setEntries] = useState<BotChatEntry[]>([]);
  const [agent, setAgent] = useState<BotChatAgentSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const queuedRef = useRef(false);

  const fetchTail = useCallback(
    async (showSpinner = false) => {
      if (!hostId || !agentId) return;
      if (busyRef.current) {
        queuedRef.current = true;
        return;
      }
      busyRef.current = true;
      if (showSpinner) setLoading(true);
      try {
        const api = getPaseoClient(hostId);
        const handle = api.agents.ref(agentId);
        const page = await handle.timeline.refetch({
          direction: "tail",
          projection: "projected",
          limit: 80,
        });
        if (page.error) {
          setError(page.error);
        } else {
          setEntries(page.entries);
          setAgent((prev) => page.agent ?? handle.current() ?? prev);
          setError(null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        busyRef.current = false;
        if (showSpinner) setLoading(false);
        if (queuedRef.current) {
          queuedRef.current = false;
          void fetchTail(false);
        }
      }
    },
    [agentId, hostId],
  );

  useEffect(() => {
    if (!hostId || !agentId) {
      setEntries([]);
      setAgent(null);
      setLoading(false);
      setError(null);
      return;
    }

    let disposed = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (disposed || debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (!disposed) void fetchTail(false);
      }, 90);
    };

    let unsubTimeline: (() => void) | null = null;
    let unsubAgent: (() => void) | null = null;

    try {
      const api = getPaseoClient(hostId);
      const handle = api.agents.ref(agentId);

      // Subscribe to live timeline events (just like oliexe/paseo-bots/client/useChat.ts)
      unsubTimeline = handle.timeline.subscribe(() => {
        if (!disposed) scheduleRefresh();
      });

      unsubAgent = handle.subscribe(() => {
        if (disposed) return;
        const snap = handle.current();
        if (snap) setAgent(snap);
        scheduleRefresh();
      });

      void handle
        .refresh()
        .then((res) => {
          if (res?.agent && !disposed) setAgent(res.agent);
        })
        .catch(() => undefined);
    } catch {
      // Initial fetch & polling fallback below
    }

    void fetchTail(true);

    return () => {
      disposed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubTimeline?.();
      unsubAgent?.();
    };
  }, [agentId, fetchTail, hostId]);

  const isRunning = agent?.status === "running" || agent?.status === "initializing";
  useEffect(() => {
    if (!hostId || !agentId || !isRunning) return;
    const interval = setInterval(() => {
      void fetchTail(false);
    }, 800);
    return () => clearInterval(interval);
  }, [agentId, fetchTail, hostId, isRunning]);

  const stop = useCallback(async () => {
    if (!hostId || !agentId) return;
    const api = getPaseoClient(hostId);
    const handle = api.agents.ref(agentId);
    const refreshed = await handle.refresh().catch(() => null);
    const pending = refreshed?.agent?.pendingPermissions?.[0];
    if (pending) {
      await handle.respondToPermission({
        requestId: pending.id,
        response: {
          behavior: "deny",
          interrupt: true,
          message: "Interrupted by user.",
        },
      });
    } else {
      await handle.reload();
    }
    await fetchTail(false);
  }, [agentId, fetchTail, hostId]);

  const respondPermission = useCallback(
    async (requestId: string, allow: boolean) => {
      if (!hostId || !agentId) return;
      const api = getPaseoClient(hostId);
      await api.agents.ref(agentId).respondToPermission({
        requestId,
        response: allow
          ? { behavior: "allow" }
          : { behavior: "deny", interrupt: false, message: "Denied by user." },
      });
      await fetchTail(false);
    },
    [agentId, fetchTail, hostId],
  );

  return {
    entries,
    agent,
    loading,
    error,
    refresh: () => fetchTail(false),
    stop,
    respondPermission,
  };
}
