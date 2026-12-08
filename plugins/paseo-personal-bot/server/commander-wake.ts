import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  DispatchCardStatus,
  PersonalBotSettings,
  SenseGuardMode,
  TaskRiskLevel,
} from "../shared/contracts";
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
  riskLevel?: TaskRiskLevel;
  summary?: string;
  provider?: string;
  /** Per-round/turn discriminator (e.g. roundId + remote updatedAt) to prevent cross-round dedupe collisions. */
  eventKey?: string;
}

export type WakeResult = "sent" | "deduped" | "skipped" | "failed";

const DEFAULT_DEDUPE_COOLDOWN_MS = 45_000;

export function buildWorkerWakePrompt(
  event: WorkerWakeEvent,
  senseGuard: SenseGuardMode = "balanced",
): string {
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

  const risk = event.riskLevel ?? "medium";
  const applyRigor =
    senseGuard !== "off" && event.status === "completed" && risk !== "low";

  const instructions: string[] = [
    "",
    "Instructions for Commander (keep it crisp and zero-fluff so you never add cognitive bloat):",
  ];

  if (event.status === "needs_input") {
    instructions.push(
      "1. State clearly in 2–3 lines what permission/input the worker is waiting for and what approving it will do.",
    );
  } else if (event.status === "failed") {
    instructions.push(
      "1. Summarize the root cause concisely and propose a concrete fix. Do NOT blindly re-dispatch the exact same failing task without fixing the cause or asking the user.",
    );
  } else if (applyRigor) {
    instructions.push(
      "1. Give a tight, high-signal report (omit any item that has nothing meaningful to say — never write filler):",
      "   - **Outcome & Evidence**: what was actually verified (commands/tests/output), plus 1 short note on what remains unverified if anything matters.",
      "   - **Assumptions / Tradeoffs**: only list non-obvious decisions or defaults the worker chose on the user's behalf.",
      "   - **Worth a quick glance**: 1 specific spot or failure mode if this change carries real risk.",
    );
    if (senseGuard === "strict" && risk === "high") {
      instructions.push(
        "   - **Quick sanity check**: add 1–2 short questions so the user can confirm they stand behind the key decision before shipping.",
      );
    }
  } else {
    instructions.push("1. Report the outcome concisely in 1–3 lines of clean Markdown.");
  }

  instructions.push(
    "2. If this finishes or shifts a durable project milestone, update MEMORY.md via personal_bot_memory_update.",
    event.status === "completed"
      ? "3. If the user's earlier plan explicitly included a next step after this, execute or propose it concisely."
      : "3. Help the user unblock or decide the next step cleanly.",
  );

  lines.push(...instructions);

  return lines.join("\n");
}

/**
 * Safely wakes the commander Personal Bot session when a dispatched worker finishes,
 * fails, or needs permission — with deduplication, loop prevention, and per-bot queueing.
 */
export class CommanderWaker {
  private recentKeys = new Map<string, number>();
  private queues = new Map<string, Promise<unknown>>();
  private readonly cooldownMs: number;
  private readonly nowFn: () => number;
  private readonly ensureCommanderFn: typeof ensureCommanderBot;

  constructor(options?: {
    cooldownMs?: number;
    now?: () => number;
    ensureCommander?: typeof ensureCommanderBot;
  }) {
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_DEDUPE_COOLDOWN_MS;
    this.nowFn = options?.now ?? (() => Date.now());
    this.ensureCommanderFn = options?.ensureCommander ?? ensureCommanderBot;
  }

  private pruneOldKeys(now: number): void {
    for (const [k, ts] of this.recentKeys.entries()) {
      if (now - ts > this.cooldownMs) {
        this.recentKeys.delete(k);
      }
    }
  }

  wake(
    paseo: PaseoApi,
    settings: PersonalBotSettings,
    event: WorkerWakeEvent,
  ): Promise<WakeResult> {
    if (!settings.autoWakeCommander) return Promise.resolve("skipped");
    if (!event.botAgentId || event.botAgentId === event.workerAgentId) {
      return Promise.resolve("skipped");
    }

    const now = this.nowFn();
    this.pruneOldKeys(now);
    const dedupeKey = [
      event.hostId ?? "local",
      event.workerAgentId,
      event.status,
      event.eventKey ?? "",
      (event.summary ?? "").trim().slice(0, 80),
    ].join("|");

    const prevTs = this.recentKeys.get(dedupeKey);
    if (prevTs !== undefined && now - prevTs < this.cooldownMs) {
      return Promise.resolve("deduped");
    }
    this.recentKeys.set(dedupeKey, now);

    const prevQueue = this.queues.get(event.botAgentId) ?? Promise.resolve();
    const nextQueue = prevQueue
      .catch(() => undefined)
      .then(async (): Promise<WakeResult> => {
        const prompt = buildWorkerWakePrompt(event, settings.senseGuard ?? "balanced");
        let targetBotId = event.botAgentId;
        try {
          const snap = await paseo.agents.ref(targetBotId).refresh().catch(() => null);
          if (!snap?.agent || snap.agent.archivedAt) {
            const fallback = await this.ensureCommanderFn(paseo, settings);
            targetBotId = fallback.agentId;
          }
          await paseo.agents.ref(targetBotId).send(prompt);
          return "sent";
        } catch {
          // Release dedupe lock on failed delivery so retries are never blocked.
          if (this.recentKeys.get(dedupeKey) === now) {
            this.recentKeys.delete(dedupeKey);
          }
          return "failed";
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
