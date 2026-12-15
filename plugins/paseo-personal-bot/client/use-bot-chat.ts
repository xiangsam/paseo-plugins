import { getPaseoClient } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import type { BotChatThread } from "../shared/contracts";

type PaseoApi = ReturnType<typeof getPaseoClient>;
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type TimelinePage = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;
export type BotChatEntry = TimelinePage["entries"][number];
export type BotChatAgentSnapshot = NonNullable<TimelinePage["agent"]>;

export type BotPermissionResponse =
  | {
      behavior: "allow";
      selectedActionId?: string;
      updatedInput?: Record<string, unknown>;
    }
  | {
      behavior: "deny";
      selectedActionId?: string;
      message?: string;
      interrupt?: boolean;
    };

export interface BotChatState {
  entries: BotChatEntry[];
  agent: BotChatAgentSnapshot | null;
  loading: boolean;
  hydrated: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  stop: () => Promise<void>;
  respondPermission: (
    requestId: string,
    response: boolean | BotPermissionResponse,
  ) => Promise<{ ok: boolean; error?: string }>;
}

function entryFingerprint(e: BotChatEntry): string {
  const item = e.item as Record<string, unknown>;
  const type = String(item.type ?? "");
  const text = typeof item.text === "string" ? item.text : "";
  const status = typeof item.status === "string" ? item.status : "";
  const name = typeof item.name === "string" ? item.name : "";
  const id = typeof item.id === "string" ? item.id : "";
  let detailTag = "";
  if (type === "tool_call" && item.detail && typeof item.detail === "object") {
    const d = item.detail as Record<string, unknown>;
    const dType = typeof d.type === "string" ? d.type : "";
    const dKey =
      typeof d.command === "string"
        ? d.command.slice(0, 40)
        : typeof d.filePath === "string"
          ? d.filePath.slice(-40)
          : typeof d.query === "string"
            ? d.query.slice(0, 40)
            : "";
    const outLen = typeof d.output === "string" ? d.output.length : 0;
    detailTag = `:${dType}:${dKey}:${outLen}`;
  }
  return `${e.seqStart}:${e.seqEnd}:${type}:${status}:${name}:${id}:${text.length}:${text.slice(-32)}${detailTag}`;
}

// Retained entries are reused by reference across refetches, so their fingerprints are cached
// instead of being recomputed for the whole tail on every streaming refresh.
const fingerprintCache = new WeakMap<BotChatEntry, string>();
function cachedEntryFingerprint(e: BotChatEntry): string {
  let fp = fingerprintCache.get(e);
  if (fp === undefined) {
    fp = entryFingerprint(e);
    fingerprintCache.set(e, fp);
  }
  return fp;
}

/**
 * Structural sharing: reuses the exact prior entry reference for every unchanged
 * historical message so React.memo skips re-rendering all unchanged timeline rows.
 */
function stabilizeEntries(prev: BotChatEntry[], next: BotChatEntry[]): BotChatEntry[] {
  if (prev.length === 0) return next;
  const prevBySeq = new Map<number, { entry: BotChatEntry; fp: string }>();
  for (const e of prev) {
    prevBySeq.set(e.seqStart, { entry: e, fp: cachedEntryFingerprint(e) });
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
    (prev.pendingPermissions?.length ?? 0) === (next.pendingPermissions?.length ?? 0) &&
    (prev.lastUsage?.contextWindowUsedTokens ?? null) ===
      (next.lastUsage?.contextWindowUsedTokens ?? null) &&
    (prev.lastUsage?.contextWindowMaxTokens ?? null) ===
      (next.lastUsage?.contextWindowMaxTokens ?? null) &&
    (prev.lastUsage?.totalCostUsd ?? null) === (next.lastUsage?.totalCostUsd ?? null)
  );
}

// Module-level warm cache so re-entering the Personal Bot screen renders
// the conversation on frame 0 with zero flash or top-to-bottom reload sweep.
const entriesMemoryCache = new Map<string, BotChatEntry[]>();
const agentMemoryCache = new Map<string, BotChatAgentSnapshot>();

/**
 * Pre-seeds an intentionally created brand-new thread as hydrated & empty so
 * clicking "+ New chat" shows the welcome state immediately with zero loading flicker.
 */
export function seedEmptyBotChatCache(hostId: string, agentId: string): void {
  if (!hostId || !agentId) return;
  const key = `${hostId}:${agentId}`;
  if (!entriesMemoryCache.has(key)) {
    entriesMemoryCache.set(key, []);
  }
}

export function useBotChat(
  hostId: string | null,
  agentId: string | null,
): BotChatState {
  const cacheKey = hostId && agentId ? `${hostId}:${agentId}` : "";
  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;

  const [entriesState, setEntriesState] = useState<{
    key: string;
    list: BotChatEntry[];
  }>(() => ({
    key: cacheKey,
    list: cacheKey ? entriesMemoryCache.get(cacheKey) ?? [] : [],
  }));
  const [agentState, setAgentState] = useState<{
    key: string;
    snap: BotChatAgentSnapshot | null;
  }>(() => ({
    key: cacheKey,
    snap: cacheKey ? agentMemoryCache.get(cacheKey) ?? null : null,
  }));
  const [loadedKey, setLoadedKey] = useState<string | null>(() =>
    cacheKey && entriesMemoryCache.has(cacheKey) ? cacheKey : null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const queuedRef = useRef(false);
  const lastLiveEventAtRef = useRef(0);

  // Synchronously derive current-thread entries/agent/hydrated BEFORE useEffect runs
  // so cold opens and thread switches never flash stale data or the empty "New chat" screen.
  const cachedEntries = cacheKey ? entriesMemoryCache.get(cacheKey) : undefined;
  const cachedAgent = cacheKey ? agentMemoryCache.get(cacheKey) : undefined;
  const entries =
    entriesState.key === cacheKey ? entriesState.list : cachedEntries ?? [];
  const agent =
    agentState.key === cacheKey ? agentState.snap : cachedAgent ?? null;
  const hydrated = Boolean(
    cacheKey && (cachedEntries !== undefined || loadedKey === cacheKey),
  );

  const fetchTail = useCallback(
    async (showSpinner = false) => {
      if (!hostId || !agentId) return;
      const key = `${hostId}:${agentId}`;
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
        if (activeKeyRef.current !== key) return;
        if (page.error) {
          setError(page.error);
          setLoadedKey(key);
        } else {
          setEntriesState((prev) => {
            const base = prev.key === key ? prev.list : entriesMemoryCache.get(key) ?? [];
            // Retain settled transcript during transient empty reconnect snapshots
            if (page.entries.length === 0 && base.length > 0 && !page.agent) {
              return prev;
            }
            const next = stabilizeEntries(base, page.entries);
            entriesMemoryCache.set(key, next);
            return prev.key === key && prev.list === next ? prev : { key, list: next };
          });
          const nextSnap = page.agent ?? handle.current() ?? null;
          if (nextSnap) {
            agentMemoryCache.set(key, nextSnap);
            setAgentState((prev) =>
              prev.key === key && sameAgentSnapshot(prev.snap, nextSnap)
                ? prev
                : { key, snap: nextSnap },
            );
          }
          setLoadedKey(key);
          setError((prev) => (prev === null ? prev : null));
        }
      } catch (err) {
        if (activeKeyRef.current !== key) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoadedKey(key);
      } finally {
        busyRef.current = false;
        if (showSpinner && activeKeyRef.current === key) setLoading(false);
        if (queuedRef.current && activeKeyRef.current === key) {
          queuedRef.current = false;
          void fetchTail(false);
        } else {
          queuedRef.current = false;
        }
      }
    },
    [agentId, hostId],
  );

  useEffect(() => {
    if (!hostId || !agentId) {
      // Keep the previously rendered transcript during brief daemon reconnects so UI never flashes blank
      setLoading(false);
      return;
    }

    const key = `${hostId}:${agentId}`;
    const warmEntries = entriesMemoryCache.get(key);
    const warmAgent = agentMemoryCache.get(key);
    setEntriesState({ key, list: warmEntries ?? [] });
    setAgentState({ key, snap: warmAgent ?? null });
    if (warmEntries !== undefined) {
      setLoadedKey(key);
    }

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
          agentMemoryCache.set(key, snap);
          setAgentState((prev) =>
            prev.key === key && sameAgentSnapshot(prev.snap, snap)
              ? prev
              : { key, snap },
          );
          const isIdle = snap.status !== "running" && snap.status !== "initializing";
          scheduleRefresh(isIdle ? 40 : 200);
        } else {
          scheduleRefresh(200);
        }
      });

      void handle
        .refresh()
        .then((res) => {
          if (res?.agent && !disposed && activeKeyRef.current === key) {
            agentMemoryCache.set(key, res.agent);
            setAgentState((prev) =>
              prev.key === key && sameAgentSnapshot(prev.snap, res.agent!)
                ? prev
                : { key, snap: res.agent! },
            );
          }
        })
        .catch(() => undefined);
    } catch {
      // Initial fetch & safety fallback below
    }

    void fetchTail(warmEntries === undefined);

    // Re-sync the timeline whenever the window/app regains focus or visibility so replies
    // delivered while the app was backgrounded or reconnecting are never missed.
    let removeFocusListeners: (() => void) | null = null;
    if (Platform.OS === "web") {
      const g = globalThis as {
        addEventListener?: (type: string, fn: () => void) => void;
        removeEventListener?: (type: string, fn: () => void) => void;
        document?: {
          visibilityState?: string;
          addEventListener?: (type: string, fn: () => void) => void;
          removeEventListener?: (type: string, fn: () => void) => void;
        };
      };
      const onResume = () => {
        if (disposed) return;
        if (g.document?.visibilityState && g.document.visibilityState !== "visible") return;
        void fetchTail(false);
      };
      g.addEventListener?.("focus", onResume);
      g.document?.addEventListener?.("visibilitychange", onResume);
      removeFocusListeners = () => {
        g.removeEventListener?.("focus", onResume);
        g.document?.removeEventListener?.("visibilitychange", onResume);
      };
    } else {
      const sub = AppState.addEventListener("change", (nextState) => {
        if (!disposed && nextState === "active") {
          void fetchTail(false);
        }
      });
      removeFocusListeners = () => sub.remove();
    }

    return () => {
      disposed = true;
      if (throttleTimer) clearTimeout(throttleTimer);
      unsubTimeline?.();
      unsubAgent?.();
      removeFocusListeners?.();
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
    async (
      requestId: string,
      response: boolean | BotPermissionResponse,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!hostId || !agentId) return { ok: false, error: "Bot session is not ready." };
      try {
        const api = getPaseoClient(hostId);
        const payload: BotPermissionResponse =
          typeof response === "boolean"
            ? response
              ? { behavior: "allow" }
              : { behavior: "deny", interrupt: false, message: "Denied by user." }
            : response;
        await api.agents.ref(agentId).respondToPermission({
          requestId,
          response: payload as Parameters<
            ReturnType<PaseoApi["agents"]["ref"]>["respondToPermission"]
          >[0]["response"],
        });
        await fetchTail(false);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    [agentId, fetchTail, hostId],
  );

  const refresh = useCallback(() => fetchTail(false), [fetchTail]);

  return useMemo(
    () => ({
      entries,
      agent,
      loading,
      hydrated,
      error,
      refresh,
      stop,
      respondPermission,
    }),
    [agent, entries, error, hydrated, loading, refresh, respondPermission, stop],
  );
}

export interface UnifiedThreadFeedItem {
  thread: BotChatThread;
  entries: BotChatEntry[];
  agent: BotChatAgentSnapshot | null;
}

export interface UnifiedThreadFeedsState {
  feeds: UnifiedThreadFeedItem[];
  respondPermissionForAgent: (
    targetAgentId: string,
    requestId: string,
    response: boolean | BotPermissionResponse,
  ) => Promise<{ ok: boolean; error?: string }>;
  stopAgent: (targetAgentId: string) => Promise<void>;
  refreshAgent: (targetAgentId: string) => Promise<void>;
}

/**
 * Subscribes in real time to sibling project/custom commander threads while viewing
 * the Unified Inbox ("收件箱") so all project conversations & reports appear in one
 * chronological feed and can be replied to or approved without switching channels.
 * Holds zero subscriptions when `enabled === false`.
 */
export function useUnifiedThreadFeeds(
  hostId: string | null,
  siblingThreads: readonly BotChatThread[],
  enabled: boolean,
): UnifiedThreadFeedsState {
  const threadsSig = useMemo(
    () =>
      enabled && hostId
        ? siblingThreads.map((th) => th.agentId).sort().join("|")
        : "",
    [enabled, hostId, siblingThreads],
  );

  const [entriesById, setEntriesById] = useState<Record<string, BotChatEntry[]>>(() => {
    const initial: Record<string, BotChatEntry[]> = {};
    if (enabled && hostId) {
      for (const th of siblingThreads) {
        const cached = entriesMemoryCache.get(`${hostId}:${th.agentId}`);
        if (cached) initial[th.agentId] = cached;
      }
    }
    return initial;
  });

  const [agentsById, setAgentsById] = useState<Record<string, BotChatAgentSnapshot | null>>(() => {
    const initial: Record<string, BotChatAgentSnapshot | null> = {};
    if (enabled && hostId) {
      for (const th of siblingThreads) {
        const cached = agentMemoryCache.get(`${hostId}:${th.agentId}`);
        if (cached) initial[th.agentId] = cached;
      }
    }
    return initial;
  });

  // Per-thread in-flight coalescing (mirrors useBotChat's busy/queued guard): without it a
  // slow host plus a fast-streaming sibling thread stacked overlapping 80-entry refetches
  // every ~220ms that could also resolve out of order.
  const inFlightRef = useRef(new Map<string, boolean>());

  const fetchOneUnguarded = useCallback(
    async (targetAgentId: string) => {
      if (!hostId || !targetAgentId) return;
      try {
        const api = getPaseoClient(hostId);
        const page = await api.agents.ref(targetAgentId).timeline.refetch({
          direction: "tail",
          projection: "projected",
          limit: 80,
        });
        const key = `${hostId}:${targetAgentId}`;
        const prev = entriesMemoryCache.get(key) ?? [];
        const stable = stabilizeEntries(prev, page.entries ?? []);
        entriesMemoryCache.set(key, stable);
        setEntriesById((curr) =>
          curr[targetAgentId] === stable ? curr : { ...curr, [targetAgentId]: stable },
        );
        if (page.agent) {
          agentMemoryCache.set(key, page.agent);
          setAgentsById((curr) =>
            sameAgentSnapshot(curr[targetAgentId] ?? null, page.agent)
              ? curr
              : { ...curr, [targetAgentId]: page.agent },
          );
        }
      } catch {
        // Best-effort sibling thread hydration
      }
    },
    [hostId],
  );

  const fetchOne = useCallback(
    async (targetAgentId: string) => {
      if (!hostId || !targetAgentId) return;
      const flightKey = `${hostId}:${targetAgentId}`;
      const inFlight = inFlightRef.current;
      if (inFlight.has(flightKey)) {
        // Coalesce: the running fetch re-runs once more after it settles.
        inFlight.set(flightKey, true);
        return;
      }
      try {
        do {
          inFlight.set(flightKey, false);
          await fetchOneUnguarded(targetAgentId);
        } while (inFlight.get(flightKey) === true);
      } finally {
        inFlight.delete(flightKey);
      }
    },
    [fetchOneUnguarded, hostId],
  );

  useEffect(() => {
    if (!enabled || !hostId || !threadsSig) return;
    const ids = threadsSig.split("|").filter(Boolean);
    if (ids.length === 0) return;

    // Warm state synchronously from module cache
    setEntriesById((curr) => {
      let changed = false;
      const next = { ...curr };
      for (const id of ids) {
        const cached = entriesMemoryCache.get(`${hostId}:${id}`);
        if (cached && next[id] !== cached) {
          next[id] = cached;
          changed = true;
        }
      }
      return changed ? next : curr;
    });
    setAgentsById((curr) => {
      let changed = false;
      const next = { ...curr };
      for (const id of ids) {
        const cached = agentMemoryCache.get(`${hostId}:${id}`);
        if (cached && !sameAgentSnapshot(next[id] ?? null, cached)) {
          next[id] = cached;
          changed = true;
        }
      }
      return changed ? next : curr;
    });

    let disposed = false;
    const cleanups: Array<() => void> = [];
    const timers = new Map<string, ReturnType<typeof setTimeout>>();

    const scheduleOne = (id: string, delayMs = 220) => {
      if (disposed || timers.has(id)) return;
      const timer = setTimeout(() => {
        timers.delete(id);
        if (!disposed) void fetchOne(id);
      }, delayMs);
      timers.set(id, timer);
    };

    try {
      const api = getPaseoClient(hostId);
      for (const id of ids) {
        const handle = api.agents.ref(id);
        const key = `${hostId}:${id}`;
        const unsubTimeline = handle.timeline.subscribe(() => {
          if (!disposed) scheduleOne(id, 220);
        });
        const unsubAgent = handle.subscribe(() => {
          if (disposed) return;
          const snap = handle.current();
          if (snap) {
            agentMemoryCache.set(key, snap);
            setAgentsById((curr) =>
              sameAgentSnapshot(curr[id] ?? null, snap) ? curr : { ...curr, [id]: snap },
            );
            const isIdle = snap.status !== "running" && snap.status !== "initializing";
            scheduleOne(id, isIdle ? 50 : 220);
          } else {
            scheduleOne(id, 220);
          }
        });
        cleanups.push(unsubTimeline, unsubAgent);
        void fetchOne(id);
      }
    } catch {
      // Best-effort subscription
    }

    return () => {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const fn of cleanups) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };
  }, [enabled, fetchOne, hostId, threadsSig]);

  const respondPermissionForAgent = useCallback(
    async (
      targetAgentId: string,
      requestId: string,
      response: boolean | BotPermissionResponse,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!hostId || !targetAgentId) return { ok: false, error: "Thread is not ready." };
      try {
        const api = getPaseoClient(hostId);
        const payload: BotPermissionResponse =
          typeof response === "boolean"
            ? response
              ? { behavior: "allow" }
              : { behavior: "deny", interrupt: false, message: "Denied by user." }
            : response;
        await api.agents.ref(targetAgentId).respondToPermission({
          requestId,
          response: payload as Parameters<
            ReturnType<PaseoApi["agents"]["ref"]>["respondToPermission"]
          >[0]["response"],
        });
        await fetchOne(targetAgentId);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    [fetchOne, hostId],
  );

  const stopAgent = useCallback(
    async (targetAgentId: string) => {
      if (!hostId || !targetAgentId) return;
      const api = getPaseoClient(hostId);
      const handle = api.agents.ref(targetAgentId);
      const refreshed = await handle.refresh().catch(() => null);
      const pending = refreshed?.agent?.pendingPermissions?.[0];
      if (pending) {
        await handle.respondToPermission({
          requestId: pending.id,
          response: { behavior: "deny", interrupt: true, message: "Interrupted by user." },
        });
      } else {
        await handle.reload();
      }
      await fetchOne(targetAgentId);
    },
    [fetchOne, hostId],
  );

  const feeds = useMemo<UnifiedThreadFeedItem[]>(() => {
    if (!enabled || !hostId) return [];
    return siblingThreads.map((thread) => ({
      thread,
      entries: entriesById[thread.agentId] ?? [],
      agent: agentsById[thread.agentId] ?? null,
    }));
  }, [agentsById, enabled, entriesById, hostId, siblingThreads]);

  return useMemo(
    () => ({
      feeds,
      respondPermissionForAgent,
      stopAgent,
      refreshAgent: fetchOne,
    }),
    [feeds, fetchOne, respondPermissionForAgent, stopAgent],
  );
}
