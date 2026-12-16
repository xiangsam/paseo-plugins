import { getPaseoClient } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import type { BotChatThread } from "../shared/contracts";
import {
  EMPTY_TIMELINE_PAGINATION,
  mergeTimelineTailPage,
  prependTimelineOlderPage,
  type TimelinePaginationMeta,
} from "../shared/timeline-pagination";

const INITIAL_TAIL_LIMIT = 80;
const OLDER_PAGE_LIMIT = 120;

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
  hasOlder: boolean;
  loadingOlder: boolean;
  loadedOlderCount: number;
  error: string | null;
  refresh: () => Promise<void>;
  loadOlder: () => Promise<number>;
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
function stabilizeEntries(prev: readonly BotChatEntry[], next: BotChatEntry[]): BotChatEntry[] {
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
  return changed ? result : (prev as BotChatEntry[]);
}

function samePaginationMeta(
  prev: TimelinePaginationMeta,
  next: TimelinePaginationMeta,
): boolean {
  return (
    prev.epoch === next.epoch &&
    prev.hasOlder === next.hasOlder &&
    prev.loadedOlderCount === next.loadedOlderCount &&
    prev.oldestCursor?.epoch === next.oldestCursor?.epoch &&
    prev.oldestCursor?.seq === next.oldestCursor?.seq
  );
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
const paginationMemoryCache = new Map<string, TimelinePaginationMeta>();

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
  if (!paginationMemoryCache.has(key)) {
    paginationMemoryCache.set(key, EMPTY_TIMELINE_PAGINATION);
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
  const [paginationState, setPaginationState] = useState<{
    key: string;
    meta: TimelinePaginationMeta;
  }>(() => ({
    key: cacheKey,
    meta: (cacheKey ? paginationMemoryCache.get(cacheKey) : undefined) ?? EMPTY_TIMELINE_PAGINATION,
  }));
  const [loading, setLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const queuedRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const lastLiveEventAtRef = useRef(0);

  // Synchronously derive current-thread entries/agent/hydrated BEFORE useEffect runs
  // so cold opens and thread switches never flash stale data or the empty "New chat" screen.
  const cachedEntries = cacheKey ? entriesMemoryCache.get(cacheKey) : undefined;
  const cachedAgent = cacheKey ? agentMemoryCache.get(cacheKey) : undefined;
  const cachedPagination = cacheKey ? paginationMemoryCache.get(cacheKey) : undefined;
  const entries =
    entriesState.key === cacheKey ? entriesState.list : cachedEntries ?? [];
  const agent =
    agentState.key === cacheKey ? agentState.snap : cachedAgent ?? null;
  const pagination =
    paginationState.key === cacheKey
      ? paginationState.meta
      : cachedPagination ?? EMPTY_TIMELINE_PAGINATION;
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
          limit: INITIAL_TAIL_LIMIT,
          wholeTurns: true,
        });
        if (activeKeyRef.current !== key) return;
        if (page.error) {
          setError(page.error);
          setLoadedKey(key);
        } else {
          const baseEntries = entriesMemoryCache.get(key) ?? [];
          const baseMeta = paginationMemoryCache.get(key) ?? EMPTY_TIMELINE_PAGINATION;
          // Retain settled transcript during transient empty reconnect snapshots
          if (!(page.entries.length === 0 && baseEntries.length > 0 && !page.agent)) {
            const merged = mergeTimelineTailPage(baseEntries, baseMeta, page, stabilizeEntries);
            entriesMemoryCache.set(key, merged.entries);
            paginationMemoryCache.set(key, merged.meta);
            setEntriesState((prev) =>
              prev.key === key && prev.list === merged.entries
                ? prev
                : { key, list: merged.entries },
            );
            setPaginationState((prev) =>
              prev.key === key && samePaginationMeta(prev.meta, merged.meta)
                ? prev
                : { key, meta: merged.meta },
            );
          }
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

  const loadOlder = useCallback(async (): Promise<number> => {
    if (!hostId || !agentId) return 0;
    const key = `${hostId}:${agentId}`;
    if (loadingOlderRef.current) return 0;
    const currentMeta = paginationMemoryCache.get(key) ?? EMPTY_TIMELINE_PAGINATION;
    if (!currentMeta.hasOlder || !currentMeta.oldestCursor) return 0;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const api = getPaseoClient(hostId);
      const handle = api.agents.ref(agentId);
      const page = await handle.timeline.refetch({
        direction: "before",
        cursor: currentMeta.oldestCursor,
        projection: "projected",
        limit: OLDER_PAGE_LIMIT,
        wholeTurns: true,
      });
      if (activeKeyRef.current !== key) return 0;
      if (page.error) {
        setError(page.error);
        return 0;
      }
      const latestEntries = entriesMemoryCache.get(key) ?? [];
      const latestMeta = paginationMemoryCache.get(key) ?? currentMeta;
      const prepended = prependTimelineOlderPage(
        latestEntries,
        latestMeta,
        page,
        stabilizeEntries,
      );
      if (prepended.stale) {
        void fetchTail(false);
        return 0;
      }
      entriesMemoryCache.set(key, prepended.entries);
      paginationMemoryCache.set(key, prepended.meta);
      setEntriesState((prev) =>
        prev.key === key && prev.list === prepended.entries
          ? prev
          : { key, list: prepended.entries },
      );
      setPaginationState((prev) =>
        prev.key === key && samePaginationMeta(prev.meta, prepended.meta)
          ? prev
          : { key, meta: prepended.meta },
      );
      return prepended.addedCount;
    } catch (err) {
      if (activeKeyRef.current === key) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return 0;
    } finally {
      loadingOlderRef.current = false;
      if (activeKeyRef.current === key) setLoadingOlder(false);
    }
  }, [agentId, fetchTail, hostId]);

  useEffect(() => {
    if (!hostId || !agentId) {
      // Keep the previously rendered transcript during brief daemon reconnects so UI never flashes blank
      setLoading(false);
      setLoadingOlder(false);
      return;
    }

    const key = `${hostId}:${agentId}`;
    const warmEntries = entriesMemoryCache.get(key);
    const warmAgent = agentMemoryCache.get(key);
    const warmMeta = paginationMemoryCache.get(key) ?? EMPTY_TIMELINE_PAGINATION;
    setEntriesState({ key, list: warmEntries ?? [] });
    setAgentState({ key, snap: warmAgent ?? null });
    setPaginationState({ key, meta: warmMeta });
    setLoadingOlder(false);
    loadingOlderRef.current = false;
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
      hasOlder: pagination.hasOlder,
      loadingOlder,
      loadedOlderCount: pagination.loadedOlderCount,
      error,
      refresh,
      loadOlder,
      stop,
      respondPermission,
    }),
    [
      agent,
      entries,
      error,
      hydrated,
      loadOlder,
      loading,
      loadingOlder,
      pagination.hasOlder,
      pagination.loadedOlderCount,
      refresh,
      respondPermission,
      stop,
    ],
  );
}

export interface UnifiedThreadFeedItem {
  thread: BotChatThread;
  entries: BotChatEntry[];
  agent: BotChatAgentSnapshot | null;
}

export interface UnifiedThreadFeedsState {
  feeds: UnifiedThreadFeedItem[];
  hasOlder: boolean;
  loadingOlder: boolean;
  loadedOlderCount: number;
  loadOlder: () => Promise<number>;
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

  const [paginationById, setPaginationById] = useState<Record<string, TimelinePaginationMeta>>(
    () => {
      const initial: Record<string, TimelinePaginationMeta> = {};
      if (enabled && hostId) {
        for (const th of siblingThreads) {
          const cached = paginationMemoryCache.get(`${hostId}:${th.agentId}`);
          if (cached) initial[th.agentId] = cached;
        }
      }
      return initial;
    },
  );
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);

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
          limit: INITIAL_TAIL_LIMIT,
          wholeTurns: true,
        });
        const key = `${hostId}:${targetAgentId}`;
        const prev = entriesMemoryCache.get(key) ?? [];
        const prevMeta = paginationMemoryCache.get(key) ?? EMPTY_TIMELINE_PAGINATION;
        if (!(page.entries.length === 0 && prev.length > 0 && !page.agent)) {
          const merged = mergeTimelineTailPage(prev, prevMeta, page, stabilizeEntries);
          entriesMemoryCache.set(key, merged.entries);
          paginationMemoryCache.set(key, merged.meta);
          setEntriesById((curr) =>
            curr[targetAgentId] === merged.entries
              ? curr
              : { ...curr, [targetAgentId]: merged.entries },
          );
          setPaginationById((curr) => {
            const existing = curr[targetAgentId];
            if (existing && samePaginationMeta(existing, merged.meta)) return curr;
            return { ...curr, [targetAgentId]: merged.meta };
          });
        }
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
    setPaginationById((curr) => {
      let changed = false;
      const next = { ...curr };
      for (const id of ids) {
        const cached = paginationMemoryCache.get(`${hostId}:${id}`);
        if (cached && (!next[id] || !samePaginationMeta(next[id]!, cached))) {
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

  const loadOlder = useCallback(async (): Promise<number> => {
    if (!enabled || !hostId || !threadsSig || loadingOlderRef.current) return 0;
    const ids = threadsSig.split("|").filter(Boolean);
    const candidates = ids.filter((id) => {
      const meta = paginationMemoryCache.get(`${hostId}:${id}`);
      return Boolean(meta?.hasOlder && meta.oldestCursor);
    });
    if (candidates.length === 0) return 0;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    let totalAdded = 0;
    try {
      const api = getPaseoClient(hostId);
      await Promise.all(
        candidates.map(async (targetAgentId) => {
          const key = `${hostId}:${targetAgentId}`;
          const currentMeta = paginationMemoryCache.get(key) ?? EMPTY_TIMELINE_PAGINATION;
          if (!currentMeta.hasOlder || !currentMeta.oldestCursor) return;
          try {
            const page = await api.agents.ref(targetAgentId).timeline.refetch({
              direction: "before",
              cursor: currentMeta.oldestCursor,
              projection: "projected",
              limit: OLDER_PAGE_LIMIT,
              wholeTurns: true,
            });
            if (page.error) return;
            const latestEntries = entriesMemoryCache.get(key) ?? [];
            const latestMeta = paginationMemoryCache.get(key) ?? currentMeta;
            const prepended = prependTimelineOlderPage(
              latestEntries,
              latestMeta,
              page,
              stabilizeEntries,
            );
            if (prepended.stale) {
              void fetchOne(targetAgentId);
              return;
            }
            entriesMemoryCache.set(key, prepended.entries);
            paginationMemoryCache.set(key, prepended.meta);
            totalAdded += prepended.addedCount;
            setEntriesById((curr) =>
              curr[targetAgentId] === prepended.entries
                ? curr
                : { ...curr, [targetAgentId]: prepended.entries },
            );
            setPaginationById((curr) => {
              const existing = curr[targetAgentId];
              if (existing && samePaginationMeta(existing, prepended.meta)) return curr;
              return { ...curr, [targetAgentId]: prepended.meta };
            });
          } catch {
            // Best-effort sibling thread older history load
          }
        }),
      );
      return totalAdded;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [enabled, fetchOne, hostId, threadsSig]);

  const hasOlder = useMemo(() => {
    if (!enabled || !hostId) return false;
    return siblingThreads.some((th) => {
      const meta = paginationById[th.agentId] ?? paginationMemoryCache.get(`${hostId}:${th.agentId}`);
      return Boolean(meta?.hasOlder);
    });
  }, [enabled, hostId, paginationById, siblingThreads]);

  const loadedOlderCount = useMemo(() => {
    if (!enabled || !hostId) return 0;
    let total = 0;
    for (const th of siblingThreads) {
      const meta = paginationById[th.agentId] ?? paginationMemoryCache.get(`${hostId}:${th.agentId}`);
      total += meta?.loadedOlderCount ?? 0;
    }
    return total;
  }, [enabled, hostId, paginationById, siblingThreads]);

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
      hasOlder,
      loadingOlder,
      loadedOlderCount,
      loadOlder,
      respondPermissionForAgent,
      stopAgent,
      refreshAgent: fetchOne,
    }),
    [
      feeds,
      fetchOne,
      hasOlder,
      loadOlder,
      loadedOlderCount,
      loadingOlder,
      respondPermissionForAgent,
      stopAgent,
    ],
  );
}
