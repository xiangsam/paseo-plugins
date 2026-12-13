import { getPaseoClient } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DispatchCardStatus, HubWorkerItem } from "../shared/contracts";
import type { PendingPermissionLike } from "./question-permission-card";
import type { BotPermissionResponse } from "./use-bot-chat";

interface LiveWorkerSnapshot {
  status: DispatchCardStatus;
  updatedAt: number;
}

interface SharedSubscription {
  refs: number;
  unsub: (() => void) | null;
  listeners: Set<(status: DispatchCardStatus) => void>;
  inFlight: boolean;
  pollTimer: ReturnType<typeof setInterval> | null;
}

const cache = new Map<string, LiveWorkerSnapshot>();
const subs = new Map<string, SharedSubscription>();

function mapSnapshotToStatus(agent: {
  archivedAt?: string | null;
  status?: string | null;
  requiresAttention?: boolean | null;
  attentionReason?: string | null;
  pendingPermissions?: readonly unknown[] | null;
}): DispatchCardStatus {
  if (agent.archivedAt) return "archived";
  const pendingCount = agent.pendingPermissions?.length ?? 0;
  if (pendingCount > 0 || (agent.requiresAttention && agent.attentionReason === "permission")) {
    return "needs_input";
  }
  if (agent.status === "running" || agent.status === "initializing") {
    return "running";
  }
  if (agent.status === "error") {
    return "failed";
  }
  return "completed";
}

function notify(key: string, status: DispatchCardStatus) {
  const prev = cache.get(key);
  if (prev && prev.status === status) return;
  cache.set(key, { status, updatedAt: Date.now() });
  const sub = subs.get(key);
  if (!sub) return;
  for (const fn of sub.listeners) {
    fn(status);
  }
}

async function refreshOnce(key: string, hostId: string, agentId: string) {
  const sub = subs.get(key);
  if (!sub || sub.inFlight) return;
  sub.inFlight = true;
  try {
    const api = getPaseoClient(hostId);
    const handle = api.agents.ref(agentId);
    const res = await handle.refresh().catch(() => null);
    const snap = res?.agent ?? handle.current();
    if (snap) {
      notify(key, mapSnapshotToStatus(snap));
    }
  } catch {
    // Host offline or agent no longer reachable; keep cached/fallback status
  } finally {
    const cur = subs.get(key);
    if (cur) cur.inFlight = false;
  }
}

/**
 * Subscribes to the real-time status of a dispatched worker agent (local or remote host)
 * with shared per-worker deduplication, so DispatchCards update in-place from
 * "running" / "needs_input" -> "completed" / "failed" / "archived".
 */
export function useLiveWorkerStatus(
  hostId: string | undefined,
  agentId: string | undefined,
  fallbackStatus: DispatchCardStatus,
): DispatchCardStatus {
  const key = hostId && agentId ? `${hostId}:${agentId}` : "";
  const [liveStatus, setLiveStatus] = useState<DispatchCardStatus | null>(
    () => (key ? cache.get(key)?.status ?? null : null),
  );

  useEffect(() => {
    if (!key || !hostId || !agentId) return;

    const cached = cache.get(key);
    if (cached) setLiveStatus(cached.status);

    let sub = subs.get(key);
    if (!sub) {
      sub = {
        refs: 0,
        unsub: null,
        listeners: new Set(),
        inFlight: false,
        pollTimer: null,
      };
      subs.set(key, sub);

      try {
        const api = getPaseoClient(hostId);
        const handle = api.agents.ref(agentId);
        const cur = handle.current();
        if (cur) {
          notify(key, mapSnapshotToStatus(cur));
        }
        sub.unsub = handle.subscribe(() => {
          const snap = handle.current();
          if (snap) notify(key, mapSnapshotToStatus(snap));
        });
      } catch {
        // Fallback refresh below
      }

      void refreshOnce(key, hostId, agentId);

      // Gentle 6s safety refresh while active (running / needs_input)
      sub.pollTimer = setInterval(() => {
        const current = cache.get(key)?.status ?? fallbackStatus;
        if (current === "running" || current === "needs_input") {
          void refreshOnce(key, hostId, agentId);
        }
      }, 6_000);
    }

    sub.refs += 1;
    const listener = (next: DispatchCardStatus) => setLiveStatus(next);
    sub.listeners.add(listener);

    return () => {
      const existing = subs.get(key);
      if (!existing) return;
      existing.listeners.delete(listener);
      existing.refs -= 1;
      if (existing.refs <= 0) {
        existing.unsub?.();
        if (existing.pollTimer) clearInterval(existing.pollTimer);
        subs.delete(key);
      }
    };
  }, [agentId, fallbackStatus, hostId, key]);

  return liveStatus ?? fallbackStatus;
}

export interface WorkerPendingPermissionItem {
  worker: HubWorkerItem;
  perm: PendingPermissionLike;
}

function normalizePendingPermissions(
  raw: readonly unknown[] | null | undefined,
): PendingPermissionLike[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: PendingPermissionLike[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) continue;
    out.push(rec as unknown as PendingPermissionLike);
  }
  return out;
}

function samePermissionList(
  prev: readonly PendingPermissionLike[] | undefined,
  next: readonly PendingPermissionLike[],
): boolean {
  if (!prev) return next.length === 0;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.id !== b.id || a.name !== b.name || a.kind !== b.kind) return false;
  }
  return true;
}

/**
 * Subscribes live to pending interactive prompts (`ask_user_question` / tool
 * permissions) on Vesper-managed active workers across local & remote hosts so
 * Vesper can render Paseo's exact native selection box in-place without waking
 * Vesper's LLM.
 */
export function useWorkerPendingPermissions(workers: readonly HubWorkerItem[]): {
  items: WorkerPendingPermissionItem[];
  respondPermission: (
    hostId: string,
    agentId: string,
    requestId: string,
    response: boolean | BotPermissionResponse,
  ) => Promise<{ ok: boolean; error?: string }>;
} {
  const activeWorkers = useMemo(() => {
    const seen = new Set<string>();
    const list: HubWorkerItem[] = [];
    for (const w of workers) {
      if (w.status !== "running" && w.status !== "needs_input") continue;
      const key = `${w.hostId}:${w.agentId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(w);
    }
    return list;
  }, [workers]);

  const activeSig = useMemo(
    () => activeWorkers.map((w) => `${w.hostId}:${w.agentId}`).sort().join("|"),
    [activeWorkers],
  );

  const workersByKeyRef = useRef<Map<string, HubWorkerItem>>(new Map());
  workersByKeyRef.current = new Map(activeWorkers.map((w) => [`${w.hostId}:${w.agentId}`, w]));

  const [permsByKey, setPermsByKey] = useState<Record<string, PendingPermissionLike[]>>({});

  useEffect(() => {
    const keys = activeSig ? activeSig.split("|") : [];
    const keySet = new Set(keys);
    setPermsByKey((prev) => {
      let changed = false;
      const next: Record<string, PendingPermissionLike[]> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (keySet.has(k)) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    if (keys.length === 0) return;

    let cancelled = false;
    const unsubs: Array<() => void> = [];
    // Last live subscription event per worker: the 5s safety poll only issues a refresh RPC for
    // workers whose live stream has been quiet, instead of N redundant RPCs every 5s.
    const lastLiveAtByKey = new Map<string, number>();

    const updateKey = (key: string, raw: readonly unknown[] | null | undefined) => {
      if (cancelled) return;
      const normalized = normalizePendingPermissions(raw);
      setPermsByKey((prev) => {
        if (samePermissionList(prev[key], normalized)) return prev;
        if (normalized.length === 0) {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        }
        return { ...prev, [key]: normalized };
      });
    };

    const refreshOne = async (key: string, hostId: string, agentId: string) => {
      try {
        const api = getPaseoClient(hostId);
        const handle = api.agents.ref(agentId);
        const res = await handle.refresh().catch(() => null);
        const snap = res?.agent ?? handle.current();
        if (snap) {
          updateKey(key, (snap as { pendingPermissions?: readonly unknown[] }).pendingPermissions);
        }
      } catch {
        // Ignore offline/transient host errors
      }
    };

    for (const key of keys) {
      const worker = workersByKeyRef.current.get(key);
      if (!worker) continue;
      const { hostId, agentId } = worker;
      try {
        const api = getPaseoClient(hostId);
        const handle = api.agents.ref(agentId);
        const cur = handle.current();
        if (cur) {
          updateKey(key, (cur as { pendingPermissions?: readonly unknown[] }).pendingPermissions);
        }
        const unsub = handle.subscribe(() => {
          const snap = handle.current();
          if (snap) {
            lastLiveAtByKey.set(key, Date.now());
            updateKey(key, (snap as { pendingPermissions?: readonly unknown[] }).pendingPermissions);
          }
        });
        unsubs.push(unsub);
      } catch {
        // Fallback refresh below
      }
      void refreshOne(key, hostId, agentId);
    }

    const pollTimer = setInterval(() => {
      const now = Date.now();
      for (const key of keys) {
        if (now - (lastLiveAtByKey.get(key) ?? 0) < 5_000) continue;
        const worker = workersByKeyRef.current.get(key);
        if (worker) void refreshOne(key, worker.hostId, worker.agentId);
      }
    }, 5_000);

    return () => {
      cancelled = true;
      clearInterval(pollTimer);
      for (const fn of unsubs) {
        try {
          fn();
        } catch {
          // Ignore unsubscribe errors
        }
      }
    };
  }, [activeSig]);

  const respondPermission = useCallback(
    async (
      hostId: string,
      agentId: string,
      requestId: string,
      response: boolean | BotPermissionResponse,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!hostId || !agentId) return { ok: false, error: "Worker session is not ready." };
      try {
        const api = getPaseoClient(hostId);
        const handle = api.agents.ref(agentId);
        const payload: BotPermissionResponse =
          typeof response === "boolean"
            ? response
              ? { behavior: "allow" }
              : { behavior: "deny", interrupt: false, message: "Denied by user." }
            : response;
        await handle.respondToPermission({
          requestId,
          response: payload as Parameters<typeof handle.respondToPermission>[0]["response"],
        });
        const key = `${hostId}:${agentId}`;
        // Optimistically remove answered permission, then confirm with refresh
        setPermsByKey((prev) => {
          const cur = prev[key];
          if (!cur) return prev;
          const remaining = cur.filter((p) => p.id !== requestId);
          if (remaining.length === 0) {
            const next = { ...prev };
            delete next[key];
            return next;
          }
          return { ...prev, [key]: remaining };
        });
        const refreshed = await handle.refresh().catch(() => null);
        if (refreshed?.agent) {
          const normalized = normalizePendingPermissions(
            (refreshed.agent as { pendingPermissions?: readonly unknown[] }).pendingPermissions,
          );
          setPermsByKey((prev) => {
            if (samePermissionList(prev[key], normalized)) return prev;
            if (normalized.length === 0) {
              const next = { ...prev };
              delete next[key];
              return next;
            }
            return { ...prev, [key]: normalized };
          });
        }
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    [],
  );

  const items = useMemo<WorkerPendingPermissionItem[]>(() => {
    const out: WorkerPendingPermissionItem[] = [];
    for (const worker of activeWorkers) {
      const key = `${worker.hostId}:${worker.agentId}`;
      const perms = permsByKey[key];
      if (!perms || perms.length === 0) continue;
      for (const perm of perms) {
        out.push({ worker, perm });
      }
    }
    return out;
  }, [activeWorkers, permsByKey]);

  return { items, respondPermission };
}
