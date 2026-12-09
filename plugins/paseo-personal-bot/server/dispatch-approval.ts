import crypto from "node:crypto";
import type { PendingDispatchApproval } from "../shared/contracts";
import { parseSystemWakeBanner } from "../shared/markdown-parser";

export type DispatchApprovalDecision =
  | {
      approved: true;
      provider?: string;
      thinkingOptionId?: string;
    }
  | {
      approved: false;
      reason?: string;
    };

interface PendingEntry {
  item: PendingDispatchApproval;
  resolve: (decision: DispatchApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 15 * 60 * 1_000;

/**
 * Returns true when the latest commander prompt came from an unattended background
 * trigger (Routine, ProactiveHeartbeat, or Worker Auto-Report triage) rather than a
 * direct user message or explicit user session handoff.
 */
export function isUnattendedCommanderTurn(latestUserText: string | null | undefined): boolean {
  if (!latestUserText || !latestUserText.trim()) return false;
  const banner = parseSystemWakeBanner(latestUserText);
  if (!banner) return false;
  return banner.kind === "routine" || banner.kind === "heartbeat" || banner.kind === "worker";
}

export class DispatchApprovalManager {
  private pending = new Map<string, PendingEntry>();
  private subscribers = new Set<(event: { items: PendingDispatchApproval[] }) => void>();
  private disposed = false;

  list(botAgentId?: string): PendingDispatchApproval[] {
    const items = [...this.pending.values()]
      .map((entry) => entry.item)
      .sort((a, b) => a.createdAt - b.createdAt);
    if (!botAgentId) return items;
    return items.filter((item) => item.botAgentId === botAgentId);
  }

  private broadcast(): void {
    const payload = { items: this.list() };
    for (const push of [...this.subscribers]) {
      try {
        push(payload);
      } catch {
        // Ignore disconnected subscriber
      }
    }
  }

  addSubscriber(
    push: (event: { items: PendingDispatchApproval[] }) => void,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal.aborted) {
      return Promise.resolve();
    }
    this.subscribers.add(push);
    try {
      push({ items: this.list() });
    } catch {
      // Ignore immediate push error
    }
    return new Promise<void>((resolve) => {
      const cleanup = () => {
        this.subscribers.delete(push);
        resolve();
      };
      if (signal.aborted) {
        cleanup();
      } else {
        signal.addEventListener("abort", cleanup, { once: true });
      }
    });
  }

  requestApproval(
    input: Omit<PendingDispatchApproval, "id" | "createdAt">,
    options?: { timeoutMs?: number },
  ): Promise<DispatchApprovalDecision> {
    if (this.disposed) {
      return Promise.resolve({ approved: false, reason: "Plugin shutting down" });
    }

    const id = `disp_${crypto.randomUUID().slice(0, 12)}`;
    const item: PendingDispatchApproval = {
      ...input,
      id,
      createdAt: Date.now(),
    };

    const timeoutMs = options?.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;

    return new Promise<DispatchApprovalDecision>((resolve) => {
      let settled = false;
      const finish = (decision: DispatchApprovalDecision) => {
        if (settled) return;
        settled = true;
        const entry = this.pending.get(id);
        if (entry?.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
        this.broadcast();
        resolve(decision);
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              finish({
                approved: false,
                reason: "Timed out waiting for dispatch confirmation.",
              });
            }, timeoutMs)
          : null;
      if (timer && typeof timer.unref === "function") timer.unref();

      this.pending.set(id, { item, resolve: finish, timer });
      this.broadcast();
    });
  }

  resolve(input: {
    id: string;
    approved: boolean;
    provider?: string;
    thinkingOptionId?: string;
    reason?: string;
  }): { ok: boolean; error?: string } {
    const entry = this.pending.get(input.id);
    if (!entry) {
      return { ok: false, error: "Pending dispatch request not found or already resolved." };
    }
    if (input.approved) {
      entry.resolve({
        approved: true,
        provider: input.provider?.trim() || undefined,
        thinkingOptionId: input.thinkingOptionId?.trim() || undefined,
      });
    } else {
      entry.resolve({
        approved: false,
        reason: input.reason?.trim() || "Cancelled by user.",
      });
    }
    return { ok: true };
  }

  cancelForBot(botAgentId: string, reason = "Commander turn ended before confirmation."): void {
    if (!botAgentId) return;
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.item.botAgentId === botAgentId) {
        this.pending.get(id)?.resolve({ approved: false, reason });
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of [...this.pending.values()]) {
      entry.resolve({ approved: false, reason: "Plugin reloaded or stopped." });
    }
    this.pending.clear();
    this.subscribers.clear();
  }
}
