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
  /** Total character length of the worker's latest reply before any truncation. */
  fullOutputChars?: number;
  /** True when `summary` is a truncated excerpt of a longer worker reply/plan/report. */
  outputTruncated?: boolean;
  provider?: string;
  /** Whether this worker was dispatched by Personal Bot or started directly / imported from CLI. */
  source?: "dispatched" | "external";
  /** Per-round/turn discriminator (e.g. roundId + remote updatedAt) to prevent cross-round dedupe collisions. */
  eventKey?: string;
  /**
   * Optional pre-delivery hook (e.g. appending a DispatchCard) executed strictly after
   * the target commander thread is confirmed idle and immediately before `send(prompt)`,
   * so asynchronous plugin cards never bisect a streaming assistant message.
   */
  beforeSend?: (resolvedBotAgentId: string) => Promise<void>;
}

export type WakeResult = "sent" | "deduped" | "skipped" | "failed";

const DEFAULT_DEDUPE_COOLDOWN_MS = 45_000;
const DEFAULT_BUSY_POLL_MS = 1_500;
const DEFAULT_BUSY_WAIT_TIMEOUT_MS = 180_000;
const DEFAULT_WAKE_SNIPPET_CHARS = 1_800;

/**
 * Formats a worker's latest reply for Commander wake prompts without silently chopping off
 * the conclusion or hiding the fact that a long plan/report was truncated.
 */
export function formatWorkerWakeSnippet(
  fullText: string | null | undefined,
  maxChars = DEFAULT_WAKE_SNIPPET_CHARS,
): { snippet?: string; totalChars: number; truncated: boolean } {
  const trimmed = typeof fullText === "string" ? fullText.trim() : "";
  if (!trimmed) return { totalChars: 0, truncated: false };
  if (trimmed.length <= maxChars) {
    return { snippet: trimmed, totalChars: trimmed.length, truncated: false };
  }
  const headChars = Math.max(240, Math.floor(maxChars * 0.62));
  const tailChars = Math.max(180, maxChars - headChars - 64);
  const omitted = Math.max(0, trimmed.length - headChars - tailChars);
  const snippet = `${trimmed.slice(0, headChars).trimEnd()}\n\n... [omitted ${omitted} chars of ${trimmed.length} total] ...\n\n${trimmed.slice(-tailChars).trimStart()}`;
  return { snippet, totalChars: trimmed.length, truncated: true };
}

export function isCommanderBusyStatus(status: unknown): boolean {
  const s = String(status ?? "");
  return s === "running" || s === "initializing" || s === "waiting";
}

/**
 * Built-in interruption judgment (no manual Focus Mode toggle required):
 * Only pop an OS desktop/mobile notification when human attention is genuinely needed
 * (failure, permission approval, or a high-risk deliverable). Routine low/medium completions
 * silently update PROJECTS.md + dispatch cards without hijacking user focus.
 */
export function shouldSendWorkerNotification(
  status: DispatchCardStatus,
  riskLevel?: TaskRiskLevel,
): boolean {
  if (status === "failed" || status === "needs_input") return true;
  if (status === "completed" && riskLevel === "high") return true;
  return false;
}

function formatEventBullet(event: WorkerWakeEvent): string {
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
  const workerLink = `[${event.taskTitle}](paseo://agent/${event.hostId ?? "local"}/${event.workerAgentId})`;
  const lines = [
    `- [${statusTag}] ${workerLink} · ${location} (hostId: ${event.hostId ?? "local"}, workspaceId: ${event.workspaceId}, workerId: ${event.workerAgentId}${event.provider ? `, provider: ${event.provider}` : ""})`,
  ];
  if (event.summary?.trim()) {
    const truncatedNote =
      event.outputTruncated && event.fullOutputChars
        ? ` (truncated excerpt from ${event.fullOutputChars} chars — call personal_bot_inspect_worker if rich details/plans may be omitted)`
        : "";
    lines.push(
      `  Output${truncatedNote}:\n  ${event.summary.trim().slice(0, 1_400).replace(/\n/g, "\n  ")}`,
    );
  }
  return lines.join("\n");
}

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

  const workerLink = `[${event.taskTitle}](paseo://agent/${event.hostId ?? "local"}/${event.workerAgentId})`;
  const headerPrefix =
    event.source === "external"
      ? "[Session Activity · Auto-Sync]"
      : "[Worker Event · Auto-Report]";
  const lines = [
    `${headerPrefix} [${statusTag}] ${event.taskTitle}`,
    `- Location: ${location} (hostId: ${event.hostId ?? "local"}, workspaceId: ${event.workspaceId})`,
    `- Worker Agent ID: ${event.workerAgentId}${event.provider ? ` · Provider: ${event.provider}` : ""}`,
    `- Clickable Worker Link: ${workerLink}`,
  ];

  if (event.summary?.trim()) {
    const truncatedHeader =
      event.outputTruncated && event.fullOutputChars
        ? ` (excerpt from ${event.fullOutputChars} chars — call personal_bot_inspect_worker BEFORE summarizing if key plan/design/review details may lie in the omitted middle)`
        : "";
    lines.push(`- Worker Output / Detail${truncatedHeader}:\n${event.summary.trim().slice(0, 2_000)}`);
  }

  const risk = event.riskLevel ?? "medium";
  const applyRigor =
    senseGuard !== "off" && event.status === "completed" && risk !== "low";
  const hasRichWorkerOutput =
    Boolean(event.outputTruncated) || (event.fullOutputChars ?? event.summary?.length ?? 0) >= 1_400;

  const instructions: string[] = [
    "",
    "Chief-of-Staff Reporting Protocol (anti-overload — concise yet faithful to critical details):",
  ];

  if (event.status === "needs_input") {
    instructions.push(
      `1. Reply in 2–4 crisp lines in the user's language linking ${workerLink}: what approval/input is needed, what approving does, and your recommended choice.`,
    );
  } else if (event.status === "failed") {
    instructions.push(
      `1. Single-Turn Autonomous Closure: if the root cause is not yet clear from the snippet, call personal_bot_inspect_worker FIRST before replying so you never dump raw symptoms on the user.`,
      `2. Reply in <= 5 lines in the user's language linking ${workerLink}: 1-line root cause + concrete Option A (Recommended) / Option B to fix. Never blindly re-dispatch the exact same failing task.`,
    );
  } else if (event.source === "external") {
    instructions.push(
      `1. This session is being driven directly by the user (or imported from CLI). Keep it ultra-light: inspect live state first if root cause is unclear (the user may already be handling it), silently update PROJECTS.md via personal_bot_projects_update only if a track's baseline/blocker changed, and reply in <= 2–3 crisp lines in the user's language linking ${workerLink} without proposing unsolicited multi-step next steps.`,
    );
  } else if (applyRigor) {
    instructions.push(
      "1. Default to an Elevator Brief (<= 6–10 lines total in the user's language; NEVER paste English boilerplate labels or headings; keep key numbers, decisions, file paths, and caveats accurate):",
      `   - Line 1: Bottom-line conclusion + key verified metric/artifact + clickable ${workerLink} (naming host & workspace).`,
      "   - Middle (1–4 tight flat 1-level bullets max, omit if empty): concrete findings, tradeoffs, caveats, or anomalies worth a glance. If you spot an unexpected anomaly/cost spike/failure, inspect 1 step deeper FIRST so you bring root cause + options instead of forcing follow-up questions.",
      hasRichWorkerOutput
        ? `   - Detail Fidelity: the worker wrote a substantial reply (${event.fullOutputChars ?? event.summary?.length ?? 0} chars). If key design/plan/review details were truncated, call personal_bot_inspect_worker first so you don't drop critical points; and if the worker contains a full proposal/plan/review/table worth reading directly, explicitly flag in 1 short phrase that the user can open ${workerLink} for the complete details.`
        : `   - If the worker produced a detailed plan/report worth reading directly beyond your brief, mention it in 1 short phrase alongside ${workerLink}.`,
      "   - Last line: **Needs your call?** — if no action is needed (or the best default is simply to keep waiting), explicitly say NO reply is needed (never force the user to burn a turn replying 'Option A' to do nothing; mention any optional override in a short parenthetical). Only offer Option A (Recommended) / Option B when progress is genuinely blocked on a human decision.",
    );
    if (senseGuard === "strict" && risk === "high") {
      instructions.push(
        "   - Strict mode: include 1–2 short sign-off questions before shipping.",
      );
    }
  } else {
    instructions.push(
      hasRichWorkerOutput
        ? `1. Reply in 3–5 crisp lines in the user's language linking ${workerLink}: bottom-line outcome + key concrete findings (call personal_bot_inspect_worker first if truncated details matter; flag in 1 short phrase if the full worker report is worth opening) + whether any user action is needed.`
        : `1. Reply in 2–3 ultra-crisp lines in the user's language linking ${workerLink}: bottom-line outcome + whether any user action is needed (usually none).`,
    );
  }

  instructions.push(
    "2. Keep PROJECTS.md alive silently: if this changes a project track's progress, baseline, active worker, or open decision, update ~/.paseo/personal-bot/PROJECTS.md via personal_bot_projects_update (only touch MEMORY.md for stable infra/preference facts).",
    event.status === "completed"
      ? "3. If the user's earlier plan explicitly authorized an automatic next step, execute it now and mention it in 1 line; otherwise wait cleanly."
      : "3. Help the user unblock or pick A/B in one reply.",
  );

  lines.push(...instructions);

  return lines.join("\n");
}

export function buildBatchedWorkerWakePrompt(
  events: readonly WorkerWakeEvent[],
  senseGuard: SenseGuardMode = "balanced",
): string {
  if (events.length === 1) {
    return buildWorkerWakePrompt(events[0]!, senseGuard);
  }
  const hasUrgent = events.some(
    (e) => e.status === "failed" || e.status === "needs_input",
  );
  const lines = [
    `[Worker Events · Batched Auto-Report (${events.length})]`,
    ...events.map(formatEventBullet),
    "",
    "Chief-of-Staff Reporting Protocol (anti-overload — combine all updates into ONE compact brief):",
    `1. Summarize all ${events.length} updates together in <= 8 lines total in the user's language (1 tight bullet per worker with its clickable paseo:// link + bottom-line outcome; put any failed/needs-approval items FIRST).`,
    hasUrgent
      ? "2. For any failed/blocked worker, inspect 1 step deeper if root cause is unclear and end with concrete Option A (Recommended) / Option B for what needs the user's call."
      : "2. End with a single line stating whether anything needs the user's call (or no action needed, PROJECTS.md updated).",
    "3. Silently update PROJECTS.md via personal_bot_projects_update with any meaningful track progress or open decisions.",
  ];
  return lines.join("\n");
}

interface PendingBatchEntry {
  event: WorkerWakeEvent;
  dedupeKey: string;
  recordedAt: number;
  resolve: (result: WakeResult) => void;
}

interface PendingBatch {
  paseo: PaseoApi;
  settings: PersonalBotSettings;
  entries: PendingBatchEntry[];
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Safely wakes the commander Personal Bot session when dispatched workers finish,
 * fail, or need permission — with deduplication, loop prevention, per-bot queueing,
 * and automatic short-window burst coalescing for non-urgent completions.
 */
export class CommanderWaker {
  private recentKeys = new Map<string, number>();
  private queues = new Map<string, Promise<unknown>>();
  private pendingBatches = new Map<string, PendingBatch>();
  private waitingForIdle = new Set<string>();
  private idleWaiters = new Map<string, Set<() => void>>();
  private disposed = false;
  private readonly cooldownMs: number;
  private readonly coalesceMs: number;
  private readonly busyPollMs: number;
  private readonly busyWaitTimeoutMs: number;
  private readonly nowFn: () => number;
  private readonly ensureCommanderFn: typeof ensureCommanderBot;

  constructor(options?: {
    cooldownMs?: number;
    /** Short window (ms) to batch concurrent non-urgent completions into 1 wake. 0 disables batching. */
    coalesceMs?: number;
    /** Poll interval (ms) while waiting for a busy commander thread to finish its current turn. */
    busyPollMs?: number;
    /** Safety ceiling (ms) for busy-wait before proceeding. */
    busyWaitTimeoutMs?: number;
    now?: () => number;
    ensureCommander?: typeof ensureCommanderBot;
  }) {
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_DEDUPE_COOLDOWN_MS;
    this.coalesceMs = options?.coalesceMs ?? 0;
    this.busyPollMs = options?.busyPollMs ?? DEFAULT_BUSY_POLL_MS;
    this.busyWaitTimeoutMs = options?.busyWaitTimeoutMs ?? DEFAULT_BUSY_WAIT_TIMEOUT_MS;
    this.nowFn = options?.now ?? (() => Date.now());
    this.ensureCommanderFn = options?.ensureCommander ?? ensureCommanderBot;
  }

  /**
   * Called from `agent.turn.after` whenever any agent finishes a turn so queued wakes
   * waiting on a busy commander thread wake up immediately (0ms) instead of waiting for poll.
   */
  notifyCommanderIdle(botAgentId: string): void {
    const waiters = this.idleWaiters.get(botAgentId);
    if (!waiters || waiters.size === 0) return;
    this.idleWaiters.delete(botAgentId);
    for (const wake of waiters) wake();
  }

  private waitForIdleSignal(botAgentId: string): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.idleWaiters.get(botAgentId);
        if (set) {
          set.delete(done);
          if (set.size === 0) this.idleWaiters.delete(botAgentId);
        }
        resolve();
      };
      let set = this.idleWaiters.get(botAgentId);
      if (!set) {
        set = new Set();
        this.idleWaiters.set(botAgentId, set);
      }
      set.add(done);
      const timer = setTimeout(done, Math.max(10, this.busyPollMs));
    });
  }

  private async resolveAndWaitUntilIdle(
    paseo: PaseoApi,
    settings: PersonalBotSettings | null,
    botAgentId: string,
  ): Promise<string> {
    let targetBotId = botAgentId;
    const startedAt = this.nowFn();
    while (!this.disposed) {
      const snap = await paseo.agents.ref(targetBotId).refresh().catch(() => null);
      if (!snap?.agent || snap.agent.archivedAt) {
        if (!settings) return targetBotId;
        const fallback = await this.ensureCommanderFn(paseo, settings);
        targetBotId = fallback.agentId;
        const fallbackSnap = await paseo.agents.ref(targetBotId).refresh().catch(() => null);
        if (!isCommanderBusyStatus(fallbackSnap?.agent?.status)) {
          return targetBotId;
        }
      } else if (!isCommanderBusyStatus(snap.agent.status)) {
        return targetBotId;
      }
      if (this.nowFn() - startedAt >= this.busyWaitTimeoutMs) {
        return targetBotId;
      }
      await this.waitForIdleSignal(targetBotId);
    }
    return targetBotId;
  }

  /**
   * Serializes a standalone commander action (such as appending a DispatchCard when
   * auto-wake is disabled, or sending a deferred handoff/routine prompt) on the same
   * per-thread idle-gated queue so it never aborts or bisects an active streaming reply.
   */
  enqueueIdleAction(
    paseo: PaseoApi,
    botAgentId: string,
    action: (resolvedBotId: string) => Promise<void>,
    settings?: PersonalBotSettings,
  ): Promise<void> {
    if (this.disposed || !botAgentId) return Promise.resolve();
    const prevQueue = this.queues.get(botAgentId) ?? Promise.resolve();
    const nextQueue = prevQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed) return;
        const targetBotId = await this.resolveAndWaitUntilIdle(
          paseo,
          settings ?? null,
          botAgentId,
        );
        if (this.disposed) return;
        await action(targetBotId);
      });
    this.queues.set(botAgentId, nextQueue);
    void nextQueue.finally(() => {
      if (this.queues.get(botAgentId) === nextQueue) {
        this.queues.delete(botAgentId);
      }
    });
    return nextQueue;
  }

  private pruneOldKeys(now: number): void {
    for (const [k, ts] of this.recentKeys.entries()) {
      if (now - ts > this.cooldownMs) {
        this.recentKeys.delete(k);
      }
    }
  }

  private enqueueBatchDelivery(
    botAgentId: string,
    paseo: PaseoApi,
    settings: PersonalBotSettings,
    initialEntries: PendingBatchEntry[],
  ): void {
    const prevQueue = this.queues.get(botAgentId) ?? Promise.resolve();
    const nextQueue = prevQueue
      .catch(() => undefined)
      .then(async (): Promise<WakeResult> => {
        const entries = [...initialEntries];
        let targetBotId = botAgentId;
        this.waitingForIdle.add(botAgentId);
        try {
          targetBotId = await this.resolveAndWaitUntilIdle(paseo, settings, targetBotId);
        } catch {
          this.waitingForIdle.delete(botAgentId);
          for (const item of entries) {
            if (this.recentKeys.get(item.dedupeKey) === item.recordedAt) {
              this.recentKeys.delete(item.dedupeKey);
            }
            item.resolve("failed");
          }
          return "failed";
        }

        // Synchronously absorb any additional events that arrived while waiting for the
        // commander thread to finish its previous turn — combines them into ONE clean batch!
        this.waitingForIdle.delete(botAgentId);
        const accumulated = this.pendingBatches.get(botAgentId);
        if (accumulated) {
          if (accumulated.timer) {
            clearTimeout(accumulated.timer);
            accumulated.timer = null;
          }
          this.pendingBatches.delete(botAgentId);
          entries.push(...accumulated.entries);
        }

        if (this.disposed) {
          for (const item of entries) item.resolve("skipped");
          return "skipped";
        }

        const events = entries.map((e) => e.event);
        const prompt = buildBatchedWorkerWakePrompt(
          events,
          settings.senseGuard ?? "balanced",
        );

        try {
          for (const item of entries) {
            if (item.event.beforeSend) {
              await item.event.beforeSend(targetBotId).catch(() => undefined);
            }
          }
          await paseo.agents.ref(targetBotId).send(prompt);
          for (const item of entries) item.resolve("sent");
          return "sent";
        } catch {
          // Release dedupe locks on failed delivery so retries are never blocked.
          for (const item of entries) {
            if (this.recentKeys.get(item.dedupeKey) === item.recordedAt) {
              this.recentKeys.delete(item.dedupeKey);
            }
            item.resolve("failed");
          }
          return "failed";
        }
      });

    this.queues.set(botAgentId, nextQueue);
    void nextQueue.finally(() => {
      if (this.queues.get(botAgentId) === nextQueue) {
        this.queues.delete(botAgentId);
      }
    });
  }

  private flushPendingBatch(botAgentId: string): void {
    const batch = this.pendingBatches.get(botAgentId);
    if (!batch) return;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    // If an active delivery is already waiting for this commander to finish its current turn,
    // keep the entries staged so it absorbs them into the same batch the moment it goes idle.
    if (this.waitingForIdle.has(botAgentId)) return;
    this.pendingBatches.delete(botAgentId);
    if (batch.entries.length === 0) return;
    this.enqueueBatchDelivery(botAgentId, batch.paseo, batch.settings, batch.entries);
  }

  wake(
    paseo: PaseoApi,
    settings: PersonalBotSettings,
    event: WorkerWakeEvent,
  ): Promise<WakeResult> {
    if (this.disposed || !settings.autoWakeCommander) return Promise.resolve("skipped");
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

    const isUrgent = event.status === "failed" || event.status === "needs_input";

    return new Promise<WakeResult>((resolve) => {
      const entry: PendingBatchEntry = {
        event,
        dedupeKey,
        recordedAt: now,
        resolve,
      };

      // If a delivery for this commander is currently waiting for an active turn to finish,
      // stage directly into pendingBatches so it gets coalesced into that delivery on idle.
      if (this.waitingForIdle.has(event.botAgentId)) {
        const existing = this.pendingBatches.get(event.botAgentId);
        if (existing) {
          existing.paseo = paseo;
          existing.settings = settings;
          existing.entries.push(entry);
        } else {
          this.pendingBatches.set(event.botAgentId, {
            paseo,
            settings,
            entries: [entry],
            timer: null,
          });
        }
        return;
      }

      const existing = this.pendingBatches.get(event.botAgentId);
      if (existing) {
        existing.paseo = paseo;
        existing.settings = settings;
        existing.entries.push(entry);
        if (isUrgent || this.coalesceMs <= 0) {
          this.flushPendingBatch(event.botAgentId);
        }
        return;
      }

      if (isUrgent || this.coalesceMs <= 0) {
        this.enqueueBatchDelivery(event.botAgentId, paseo, settings, [entry]);
        return;
      }

      const batch: PendingBatch = {
        paseo,
        settings,
        entries: [entry],
        timer: setTimeout(() => {
          this.flushPendingBatch(event.botAgentId);
        }, this.coalesceMs),
      };
      this.pendingBatches.set(event.botAgentId, batch);
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const waiters of this.idleWaiters.values()) {
      for (const wake of waiters) wake();
    }
    this.idleWaiters.clear();
    this.waitingForIdle.clear();
    for (const batch of this.pendingBatches.values()) {
      if (batch.timer) clearTimeout(batch.timer);
      for (const item of batch.entries) {
        item.resolve("skipped");
      }
    }
    this.pendingBatches.clear();
    this.recentKeys.clear();
    this.queues.clear();
  }
}
