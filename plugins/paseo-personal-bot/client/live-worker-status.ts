import { getPaseoClient } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import type { DispatchCardStatus } from "../shared/contracts";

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
