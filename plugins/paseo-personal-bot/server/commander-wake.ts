import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { DispatchCardStatus, PersonalBotSettings } from "../shared/contracts";
import { ensureCommanderBot } from "./bot-manager";

type PaseoApi = PluginHandlerContext["paseo"];

export interface WorkerWakeEvent {
  botAgentId: string;
  workerAgentId: string;
  hostId?: string;
  hostLabel?: string;
  workspaceId: string;
  workspaceName: string;
  taskTitle: string;
  status: DispatchCardStatus;
  summary?: string;
  provider?: string;
}

const DEDUPE_COOLDOWN_MS = 45_000;

export function buildWorkerWakePrompt(event: WorkerWakeEvent): string {
  const statusTag =
    event.status === "completed"
      ? "COMPLETED"
      : event.status === "failed"
        ? "FAILED"
        : event.status === "needs_input"
          ? "NEEDS APPROVAL"
          : event.status.toUpperCase();

  const location = event.hostLabel
    ? `${event.hostLabel} / ${event.workspaceName}`
    : event.workspaceName;

  const lines = [
    `[Worker Event · Auto-Report] [${statusTag}] ${event.taskTitle}`,
    `- Location: ${location} (hostId: ${event.hostId ?? "local"}, workspaceId: ${event.workspaceId})`,
    `- Worker Agent ID: ${event.workerAgentId}${event.provider ? ` · Provider: ${event.provider}` : ""}`,
  ];

  if (event.summary?.trim()) {
    lines.push(`- Worker Output / Detail:\n${event.summary.trim().slice(0, 800)}`);
  }

  lines.push(
    "",
    "Instructions for Commander:",
    "1. Briefly report this outcome to the user in crisp Markdown.",
    "2. If this advances or finishes a tracked project goal, record the key milestone in MEMORY.md via personal_bot_memory_update.",
    event.status === "needs_input"
      ? "3. Clearly explain what permission/input the worker is waiting for so the user can approve or guide it."
      : event.status === "failed"
        ? "3. Diagnose the failure concisely and propose a concrete next step. Do NOT blindly re-dispatch the exact same failing task without fixing the cause or asking the user."
        : "3. If the user's earlier multi-step plan explicitly called for a follow-up task once this finished, execute or propose the next step now.",
  );

  return lines.join("\n");
}

/**
 * Safely wakes the commander Personal Bot session when a dispatched worker finishes,
 * fails, or needs permission — with deduplication, loop prevention, and per-bot queueing.
 */
export class CommanderWaker {
  private recentKeys = new Map<string, number>();
  private queues = new Map<string, Promise<void>>();

  private pruneOldKeys(now: number): void {
    for (const [k, ts] of this.recentKeys.entries()) {
      if (now - ts > DEDUPE_COOLDOWN_MS) {
        this.recentKeys.delete(k);
      }
    }
  }

  wake(
    paseo: PaseoApi,
    settings: PersonalBotSettings,
    event: WorkerWakeEvent,
  ): Promise<void> {
    if (!settings.autoWakeCommander) return Promise.resolve();
    if (!event.botAgentId || event.botAgentId === event.workerAgentId) {
      return Promise.resolve();
    }

    const now = Date.now();
    this.pruneOldKeys(now);
    const dedupeKey = [
      event.hostId ?? "local",
      event.workerAgentId,
      event.status,
      (event.summary ?? "").trim().slice(0, 80),
    ].join("|");

    const prevTs = this.recentKeys.get(dedupeKey);
    if (prevTs && now - prevTs < DEDUPE_COOLDOWN_MS) {
      return Promise.resolve();
    }
    this.recentKeys.set(dedupeKey, now);

    const prevQueue = this.queues.get(event.botAgentId) ?? Promise.resolve();
    const nextQueue = prevQueue
      .catch(() => undefined)
      .then(async () => {
        const prompt = buildWorkerWakePrompt(event);
        let targetBotId = event.botAgentId;
        try {
          const snap = await paseo.agents.ref(targetBotId).refresh().catch(() => null);
          if (!snap?.agent || snap.agent.archivedAt) {
            const fallback = await ensureCommanderBot(paseo, settings);
            targetBotId = fallback.agentId;
          }
          await paseo.agents.ref(targetBotId).send(prompt);
        } catch {
          // Best-effort auto-wake; never crash daemon hook
        }
      });

    this.queues.set(event.botAgentId, nextQueue);
    void nextQueue.finally(() => {
      if (this.queues.get(event.botAgentId) === nextQueue) {
        this.queues.delete(event.botAgentId);
      }
    });
    return nextQueue;
  }

  dispose(): void {
    this.recentKeys.clear();
    this.queues.clear();
  }
}
