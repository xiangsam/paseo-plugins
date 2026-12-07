import { getPaseoClient } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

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

function entryFingerprint(e: BotChatEntry): string {
  const item = e.item as Record<string, unknown>;
  const type = String(item.type ?? "");
  const text = typeof item.text === "string" ? item.text : "";
  const status = typeof item.status === "string" ? item.status : "";
  const name = typeof item.name === "string" ? item.name : "";
  const id = typeof item.id === "string" ? item.id : "";
  return `${e.seqStart}:${e.seqEnd}:${type}:${status}:${name}:${id}:${text.length}:${text.slice(-32)}`;
}

/**
 * Structural sharing: reuses the exact prior entry reference for every unchanged
 * historical message so React.memo skips re-rendering all unchanged timeline rows.
 */
function stabilizeEntries(prev: BotChatEntry[], next: BotChatEntry[]): BotChatEntry[] {
  if (prev.length === 0) return next;
  const prevBySeq = new Map<number, { entry: BotChatEntry; fp: string }>();
  for (const e of prev) {
    prevBySeq.set(e.seqStart, { entry: e, fp: entryFingerprint(e) });
  }
  let changed = prev.length !== next.length;
  const result = next.map((e, idx) => {
    const existing = prevBySeq.get(e.seqStart);
    if (existing && existing.fp === entryFingerprint(e)) {
      if (prev[idx] !== existing.entry) changed = true;
      return existing.entry;
    }
    changed = true;
    return e;
  });
  return changed ? result : prev;
}

function sameAgentSnapshot(
  prev: BotChatAgentSnapshot | null,
  next: BotChatAgentSnapshot | null,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.id === next.id &&
    prev.status === next.status &&
    prev.provider === next.provider &&
    prev.model === next.model &&
    prev.thinkingOptionId === next.thinkingOptionId &&
    prev.updatedAt === next.updatedAt &&
    (prev.pendingPermissions?.length ?? 0) === (next.pendingPermissions?.length ?? 0)
  );
}

// Module-level warm cache so re-entering the Personal Bot screen renders
// the conversation on frame 0 with zero flash or top-to-bottom reload sweep.
const entriesMemoryCache = new Map<string, BotChatEntry[]>();
const agentMemoryCache = new Map<string, BotChatAgentSnapshot>();

export function useBotChat(
  hostId: string | null,
  agentId: string | null,
): BotChatState {
  const cacheKey = hostId && agentId ? `${hostId}:${agentId}` : "";
  const [entries, setEntries] = useState<BotChatEntry[]>(() =>
    cacheKey ? entriesMemoryCache.get(cacheKey) ?? [] : [],
  );
  const [agent, setAgent] = useState<BotChatAgentSnapshot | null>(() =>
    cacheKey ? agentMemoryCache.get(cacheKey) ?? null : null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const queuedRef = useRef(false);
  const lastLiveEventAtRef = useRef(0);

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
          const key = `${hostId}:${agentId}`;
          setEntries((prev) => {
            const next = stabilizeEntries(prev, page.entries);
            entriesMemoryCache.set(key, next);
            return next;
          });
          const nextSnap = page.agent ?? handle.current() ?? null;
          if (nextSnap) {
            agentMemoryCache.set(key, nextSnap);
            setAgent((prev) => (sameAgentSnapshot(prev, nextSnap) ? prev : nextSnap));
          }
          setError((prev) => (prev === null ? prev : null));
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

    const key = `${hostId}:${agentId}`;
    const warmEntries = entriesMemoryCache.get(key);
    const warmAgent = agentMemoryCache.get(key);
    if (warmEntries) setEntries(warmEntries);
    if (warmAgent) setAgent(warmAgent);

    let disposed = false;
    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = (delayMs = 200) => {
      lastLiveEventAtRef.current = Date.now();
      if (disposed || throttleTimer) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (!disposed) void fetchTail(false);
      }, delayMs);
    };

    let unsubTimeline: (() => void) | null = null;
    let unsubAgent: (() => void) | null = null;

    try {
      const api = getPaseoClient(hostId);
      const handle = api.agents.ref(agentId);

      unsubTimeline = handle.timeline.subscribe(() => {
        if (!disposed) scheduleRefresh(200);
      });

      unsubAgent = handle.subscribe(() => {
        if (disposed) return;
        const snap = handle.current();
        if (snap) {
          setAgent((prev) => (sameAgentSnapshot(prev, snap) ? prev : snap));
          const isIdle = snap.status !== "running" && snap.status !== "initializing";
          scheduleRefresh(isIdle ? 40 : 200);
        } else {
          scheduleRefresh(200);
        }
      });

      void handle
        .refresh()
        .then((res) => {
          if (res?.agent && !disposed) {
            setAgent((prev) => (sameAgentSnapshot(prev, res.agent!) ? prev : res.agent!));
          }
        })
        .catch(() => undefined);
    } catch {
      // Initial fetch & safety fallback below
    }

    void fetchTail(!warmEntries);

    return () => {
      disposed = true;
      if (throttleTimer) clearTimeout(throttleTimer);
      unsubTimeline?.();
      unsubAgent?.();
    };
  }, [agentId, fetchTail, hostId]);

  // Low-frequency safety poll ONLY when live subscription has been quiet for >2s
  const isRunning = agent?.status === "running" || agent?.status === "initializing";
  useEffect(() => {
    if (!hostId || !agentId || !isRunning) return;
    const interval = setInterval(() => {
      if (Date.now() - lastLiveEventAtRef.current > 2_000) {
        void fetchTail(false);
      }
    }, 2_500);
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

  const refresh = useCallback(() => fetchTail(false), [fetchTail]);

  return useMemo(
    () => ({
      entries,
      agent,
      loading,
      error,
      refresh,
      stop,
      respondPermission,
    }),
    [agent, entries, error, loading, refresh, respondPermission, stop],
  );
}
