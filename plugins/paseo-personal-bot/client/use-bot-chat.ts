import { getPaseoClient } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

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
