import { buildChatFeedBlocks, type TimelineEntryLike } from "./activity-summary";
import type { PendingDecisionItem } from "./contracts";
import {
  type DecisionRuleLike,
  isDecisionRequestMessage,
  isDecisionResolvedByRules,
  parseSystemWakeBanner,
} from "./markdown-parser";

export type SidebarBotLiveStatus = "idle" | "running" | "needs_input" | "failed";

/**
 * Resolves the list of genuinely online host IDs for sidebar real-time agent subscriptions.
 *
 * Critical bug guard:
 * Never blindly include `botHostId` when `hosts` already reports `botHostId` as
 * `"connecting"` / `"offline"` / `"error"`. Doing so froze `onlineHostIdsKey` to the same
 * string across `connecting -> online` and `offline -> online`, causing `getPaseoClient()`
 * to fail once while disconnected and the subscription `useEffect` to NEVER re-run once
 * the remote daemon came online!
 *
 * Only fall back to `[botHostId]` when `hosts` is completely empty (older mobile clients
 * whose `useHosts()` list is not yet populated).
 */
export function resolveSidebarOnlineHostIds(
  botHostId: string | undefined,
  hosts: readonly { serverId: string; status: string }[],
): string[] {
  const ids = new Set<string>();
  if (hosts.length === 0) {
    if (botHostId) ids.add(botHostId);
    return Array.from(ids);
  }
  for (const h of hosts) {
    if (h.status === "online" && h.serverId) {
      ids.add(h.serverId);
    }
  }
  return Array.from(ids).sort();
}

/**
 * Classifies a Paseo agent snapshot into a normalized live sidebar status.
 * Treats `"running"`, `"initializing"`, and `"waiting"` as active `"running"` so waiting
 * commanders/workers never appear falsely idle/standby.
 */
export function classifySidebarAgentStatus(agent: {
  status?: unknown;
  requiresAttention?: unknown;
  attentionReason?: unknown;
  pendingPermissions?: readonly unknown[];
}): SidebarBotLiveStatus {
  const pendingCount = Array.isArray(agent.pendingPermissions)
    ? agent.pendingPermissions.length
    : 0;
  if (
    pendingCount > 0 ||
    (Boolean(agent.requiresAttention) && agent.attentionReason === "permission")
  ) {
    return "needs_input";
  }
  const st = String(agent.status ?? "");
  if (st === "running" || st === "initializing" || st === "waiting") {
    return "running";
  }
  if (st === "error" || st === "failed") {
    return "failed";
  }
  return "idle";
}

function isNonHumanSystemMessage(text: string): boolean {
  if (parseSystemWakeBanner(text) !== null) return true;
  const trimmed = text.trim();
  if (/^\[(?:线程无损交接|Thread Handoff)/i.test(trimmed)) return true;
  return false;
}

/**
 * Extracts currently unanswered decision-bearing assistant replies from a commander
 * thread's recent timeline tail.
 *
 * Walks backwards from the latest block and stops at the most recent real human user
 * message (ignoring automated worker auto-reports, heartbeat wakes, handoffs, and silent
 * archive sweeps). Any assistant decision prompt after that point that is not already
 * resolved by `resolvedDecisionRules` is returned with the exact canonical key
 * (`<threadAgentId>:<block.key>`) used by `BotChatView`.
 */
export function extractPendingDecisionsFromTimeline(input: {
  threadAgentId: string;
  entries: readonly TimelineEntryLike[];
  resolvedDecisionRules?: readonly DecisionRuleLike[];
}): PendingDecisionItem[] {
  const { threadAgentId, entries, resolvedDecisionRules } = input;
  if (!threadAgentId || entries.length === 0) return [];

  const blocks = buildChatFeedBlocks(entries);
  if (blocks.length === 0) return [];

  // Pre-filter out silent archive-sweep housekeeping turns cleanly (forward pass).
  const visibleBlocks: typeof blocks = [];
  let skippingArchiveSweep = false;
  for (const b of blocks) {
    if (b.kind === "user") {
      const wake = parseSystemWakeBanner(b.text);
      if (wake?.isArchiveSweep) {
        skippingArchiveSweep = true;
        continue;
      }
      skippingArchiveSweep = false;
      visibleBlocks.push(b);
      continue;
    }
    if (skippingArchiveSweep) continue;
    visibleBlocks.push(b);
  }

  const pending: PendingDecisionItem[] = [];
  for (let i = visibleBlocks.length - 1; i >= 0; i--) {
    const b = visibleBlocks[i]!;
    if (b.kind === "user") {
      if (!isNonHumanSystemMessage(b.text)) {
        // User has already sent a real reply after any earlier decisions in this thread.
        break;
      }
      continue;
    }
    if (b.kind !== "assistant") continue;
    if (!isDecisionRequestMessage(b.text)) continue;

    const alreadyResolved = isDecisionResolvedByRules(
      {
        threadAgentId,
        text: b.text,
        timestampMs: b.timestampMs,
      },
      resolvedDecisionRules,
    );
    if (alreadyResolved) continue;

    pending.push({
      canonicalKey: `${threadAgentId}:${b.key}`,
      threadAgentId,
      timestampMs: b.timestampMs ?? 0,
    });
  }

  // Chronological order (oldest pending first)
  pending.reverse();
  return pending;
}

/**
 * Counts how many server-detected pending decisions are still unread after applying
 * the user's local `decisionReadMap` (`paseo-personal-bot:decision-read`) and optional
 * live unread keys reported by a currently-mounted `BotChatView`.
 */
export function countUnreadPendingDecisions(input: {
  pendingDecisions: readonly PendingDecisionItem[];
  decisionReadMap: Readonly<Record<string, number>>;
  liveUnreadKeys?: readonly string[] | null;
}): number {
  const unreadSet = new Set<string>();
  for (const item of input.pendingDecisions) {
    const localVal = input.decisionReadMap[item.canonicalKey];
    if (typeof localVal === "number" && localVal > 0) {
      // User explicitly marked this decision read locally (or replied to it)
      continue;
    }
    unreadSet.add(item.canonicalKey);
  }
  if (input.liveUnreadKeys) {
    for (const key of input.liveUnreadKeys) {
      const localVal = input.decisionReadMap[key];
      if (typeof localVal === "number" && localVal > 0) continue;
      unreadSet.add(key);
    }
  }
  return unreadSet.size;
}

/**
 * Counts commander threads that have a newer real message than the user's persisted
 * read watermark (`paseo-personal-bot:thread-read-at`). Threads without an initialized
 * watermark (`lastReadMs <= 0`) are ignored so cold launch never shows false unread badges.
 */
export function countUnreadCommanderThreads(
  threads: readonly {
    agentId: string;
    hasMessages?: boolean;
    lastMessageAt?: string | null;
    updatedAt: string;
  }[],
  threadReadAtMap: Readonly<Record<string, number>>,
): number {
  let count = 0;
  for (const th of threads) {
    if (th.hasMessages === false) continue;
    const lastReadMs = threadReadAtMap[th.agentId] ?? 0;
    if (lastReadMs <= 0) continue;
    const rawIso = th.lastMessageAt || th.updatedAt;
    const msgMs = rawIso ? Date.parse(rawIso) : Number.NaN;
    if (Number.isFinite(msgMs) && msgMs > lastReadMs + 1_000) {
      count += 1;
    }
  }
  return count;
}
