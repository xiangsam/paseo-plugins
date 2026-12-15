import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  BOT_RISK_LEVEL_LABEL,
  BOT_TASK_TITLE_LABEL,
  hasPendingSubagentCallback,
  isDelegatedSubagent,
  SUBAGENT_CALLBACK_GRACE_MS,
  type DispatchCardStatus,
  type PersonalBotSettings,
  type TaskRiskLevel,
} from "../shared/contracts";
import { appendDispatchCard, inspectWorkerAcrossHosts } from "./bot-manager";
import {
  formatWorkerWakeSnippet,
  shouldSendWorkerNotification,
  type CommanderWaker,
} from "./commander-wake";
import type { MultiHostBridge } from "./host-bridge";

type PaseoApi = PluginHandlerContext["paseo"];

const DEFAULT_TRACKED_WORKERS_PATH = path.join(
  os.homedir(),
  ".paseo",
  "personal-bot",
  "tracked-workers.json",
);
const MANAGED_SESSIONS_FILENAME = "managed-sessions.json";
const MAX_MANAGED_SESSION_ENTRIES = 200;
const TRACK_EXPIRE_MS = 12 * 3_600_000;
const DIRECT_ACTIVITY_EXPIRE_MS = 24 * 3_600_000;
const MAX_INSPECTED_MARKS = 256;
const MAX_DIRECT_ACTIVITY_ENTRIES = 16;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_STARTUP_GRACE_MS = 45_000;
const DEFAULT_RECONNECT_DELAY_MS = 650;
const DEFAULT_SUBAGENT_SETTLE_GRACE_MS = 15_000;

export function normalizePromptPrefix(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.slice(0, 120);
}

export interface RecentDirectActivity {
  hostId: string;
  hostLabel: string;
  workspaceId: string;
  workspaceName: string;
  agentId: string;
  taskTitle: string;
  provider?: string;
  finishedAt: string;
  summary?: string;
}

export interface TrackedRemoteWorker {
  hostId: string;
  hostLabel: string;
  workspaceId: string;
  workspaceName: string;
  projectName?: string | null;
  agentId: string;
  botAgentId: string;
  taskTitle: string;
  riskLevel?: TaskRiskLevel;
  provider: string;
  source?: "dispatched" | "external";
  lastStatus: DispatchCardStatus;
  lastPermissionCount: number;
  startedAt: number;
  /** Unique identifier for the current tracked round (regenerated on dispatch or message_worker). */
  roundId: string;
  /** Whether this round has been observed in running/initializing/needs_input state. */
  observedRunning: boolean;
  /** Pre-prompt updatedAt captured before sending a follow-up prompt. */
  baselineUpdatedAt?: string | null;
  /** Pre-prompt latest assistant message prefix captured before sending a follow-up prompt. */
  baselineAssistantText?: string | null;
  /** Pre-prompt latest user message prefix (used to distinguish a newly typed direct user message). */
  baselineUserText?: string | null;
  /** Normalized prefix of the prompt sent by Personal Bot in this round (for mid-round user takeover detection). */
  dispatchedPromptPrefix?: string | null;
  /** Round ID for which terminal card & notification were already emitted (allows safe wake retries). */
  terminalCardSentForRound?: string | null;
  /** Pending needs_input eventKey awaiting wake retry after transient send failure. */
  pendingNeedsInputWakeKey?: string | null;
  /** Timestamp when active delegated subagent or background work was last observed in this round. */
  lastDelegatedActivityAt?: number | null;
  /** Parent worker's own updatedAt when delegated activity was last observed (avoids cross-host clock skew). */
  lastDelegatedParentUpdatedAt?: string | null;
}

export interface TrackRemoteWorkerInput {
  hostId: string;
  hostLabel?: string;
  workspaceId?: string;
  workspaceName?: string;
  projectName?: string | null;
  agentId: string;
  botAgentId: string;
  taskTitle?: string;
  riskLevel?: TaskRiskLevel;
  provider?: string;
  observedRunning?: boolean;
  baselineUpdatedAt?: string | null;
  baselineAssistantText?: string | null;
  baselineUserText?: string | null;
  dispatchedPrompt?: string | null;
}

export interface ManagedSessionMeta {
  managedAt: number;
  promptPrefix?: string | null;
  lastUserMessageAt?: string | null;
  /** Epoch ms when Vesper successfully received a clean completion report for this worker. */
  lastReportedAt?: number | null;
  /** Worker updatedAt ISO timestamp at the time its clean completion was reported. */
  lastReportedUpdatedAt?: string | null;
}

export interface AutoArchiveEligibility {
  eligible: boolean;
  reason?: string;
  reportedAt?: number | null;
  idleMinutes?: number;
}

export interface ObservedRemoteWorker {
  hostId: string;
  hostLabel: string;
  workspaceId: string;
  workspaceName: string;
  projectName?: string | null;
  agentId: string;
  botAgentId: string;
  taskTitle: string;
  riskLevel?: TaskRiskLevel;
  provider: string;
  status: DispatchCardStatus;
  source?: "dispatched" | "external";
  lastUserMessageAt?: string | null;
}

export interface RemoteWorkerMonitorOptions {
  storagePath?: string;
  pollIntervalMs?: number;
  ambientReconcileIntervalMs?: number;
  startupGraceMs?: number;
  reconnectDelayMs?: number;
  subagentCallbackGraceMs?: number;
  subagentSettleGraceMs?: number;
  now?: () => number;
  inspectWorker?: typeof inspectWorkerAcrossHosts;
  appendCard?: typeof appendDispatchCard;
  reconcileRunning?: (paseo: PaseoApi) => Promise<ObservedRemoteWorker[]>;
  resolveReportBotAgentId?: (
    paseo: PaseoApi,
    settings: PersonalBotSettings,
    entry: TrackedRemoteWorker,
    cwd?: string | null,
  ) => Promise<string | null>;
  clearAttention?: (input: {
    hostId: string;
    hostLabel: string;
    agentId: string;
  }) => Promise<boolean>;
}

function basenameLike(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, "");
  const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

/**
 * Watches workers dispatched or continued on remote hosts (where this plugin is NOT installed)
 * and proactively reports completions, failures, and permission waits back into
 * Personal Bot's timeline + Paseo notifications + CommanderWaker.
 *
 * Persists tracked workers to ~/.paseo/personal-bot/tracked-workers.json so
 * plugin reloads, bridge reconnects, or daemon restarts never drop active remote workers.
 */
export class RemoteWorkerMonitor {
  private tracked = new Map<string, TrackedRemoteWorker>();
  private recentDirectActivity = new Map<string, { item: RecentDirectActivity; recordedAt: number }>();
  private inspectedAtByAgent = new Map<string, number>();
  private activeLocalBotTurns = new Map<
    string,
    { botAgentId: string; startedAt: number; dispatchedPromptPrefix?: string | null }
  >();
  private handedOffSessions = new Set<string>();
  private managedMeta = new Map<string, ManagedSessionMeta>();
  private releasedSessions = new Set<string>();
  // Only consulted while the persisted managed-sessions file is loading; cleared and no longer
  // grown afterwards so it can't accumulate every session key over days of uptime.
  private mutatedManagedKeys = new Set<string>();
  private managedLoadSettled = false;
  private livePaseo: PaseoApi | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ambientTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private repollRequested = false;
  private disposed = false;
  private loadPromise: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private reconcileRunningFn: ((paseo: PaseoApi) => Promise<ObservedRemoteWorker[]>) | null;
  private resolveReportBotAgentIdFn:
    | ((
        paseo: PaseoApi,
        settings: PersonalBotSettings,
        entry: TrackedRemoteWorker,
        cwd?: string | null,
      ) => Promise<string | null>)
    | null;

  private readonly storagePath: string;
  private readonly managedStoragePath: string;
  private readonly pollIntervalMs: number;
  private readonly ambientReconcileIntervalMs: number;
  private readonly startupGraceMs: number;
  private readonly reconnectDelayMs: number;
  private readonly subagentCallbackGraceMs: number;
  private readonly subagentSettleGraceMs: number;
  private readonly nowFn: () => number;
  private readonly inspectWorkerFn: typeof inspectWorkerAcrossHosts;
  private readonly appendCardFn: typeof appendDispatchCard;
  private readonly clearAttentionFn:
    | ((input: { hostId: string; hostLabel: string; agentId: string }) => Promise<boolean>)
    | null;

  constructor(
    private readonly readSettings: () => Promise<PersonalBotSettings>,
    private readonly bridge: MultiHostBridge,
    private readonly notifications: PluginServerContext["notifications"],
    private readonly waker: CommanderWaker,
    options?: RemoteWorkerMonitorOptions,
  ) {
    this.storagePath = options?.storagePath ?? DEFAULT_TRACKED_WORKERS_PATH;
    this.managedStoragePath = path.join(
      path.dirname(this.storagePath),
      MANAGED_SESSIONS_FILENAME,
    );
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.ambientReconcileIntervalMs = options?.ambientReconcileIntervalMs ?? 0;
    this.startupGraceMs = options?.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS;
    this.reconnectDelayMs = options?.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.subagentCallbackGraceMs =
      options?.subagentCallbackGraceMs ?? SUBAGENT_CALLBACK_GRACE_MS;
    this.subagentSettleGraceMs =
      options?.subagentSettleGraceMs ?? DEFAULT_SUBAGENT_SETTLE_GRACE_MS;
    this.nowFn = options?.now ?? (() => Date.now());
    this.inspectWorkerFn = options?.inspectWorker ?? inspectWorkerAcrossHosts;
    this.appendCardFn = options?.appendCard ?? appendDispatchCard;
    this.reconcileRunningFn = options?.reconcileRunning ?? null;
    this.resolveReportBotAgentIdFn = options?.resolveReportBotAgentId ?? null;
    this.clearAttentionFn = options?.clearAttention ?? null;
  }

  setReconcileRunning(fn: ((paseo: PaseoApi) => Promise<ObservedRemoteWorker[]>) | null): void {
    this.reconcileRunningFn = fn;
  }

  setResolveReportBotAgentId(
    fn:
      | ((
          paseo: PaseoApi,
          settings: PersonalBotSettings,
          entry: TrackedRemoteWorker,
          cwd?: string | null,
        ) => Promise<string | null>)
      | null,
  ): void {
    this.resolveReportBotAgentIdFn = fn;
  }

  listTracked(): TrackedRemoteWorker[] {
    return [...this.tracked.values()];
  }

  private capSet(set: Set<string>, limit = MAX_MANAGED_SESSION_ENTRIES): void {
    while (set.size > limit) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private addManagedKey(
    key: string,
    meta?: {
      promptPrefix?: string | null;
      lastUserMessageAt?: string | null;
      lastReportedAt?: number | null;
      lastReportedUpdatedAt?: string | null;
      resetReported?: boolean;
    },
  ): boolean {
    const removedReleased = this.releasedSessions.delete(key);
    const hadManaged = this.handedOffSessions.has(key);
    if (hadManaged) {
      this.handedOffSessions.delete(key);
    }
    this.handedOffSessions.add(key);
    this.capSet(this.handedOffSessions);
    const prevMeta = this.managedMeta.get(key);
    const nextPromptPrefix =
      meta?.promptPrefix !== undefined
        ? normalizePromptPrefix(meta.promptPrefix)
        : prevMeta?.promptPrefix ?? null;
    const nextLastUserMessageAt =
      meta?.lastUserMessageAt !== undefined
        ? meta.lastUserMessageAt
        : prevMeta?.lastUserMessageAt ?? null;
    const nextLastReportedAt = meta?.resetReported
      ? null
      : meta?.lastReportedAt !== undefined
        ? meta.lastReportedAt
        : prevMeta?.lastReportedAt ?? null;
    const nextLastReportedUpdatedAt = meta?.resetReported
      ? null
      : meta?.lastReportedUpdatedAt !== undefined
        ? meta.lastReportedUpdatedAt
        : prevMeta?.lastReportedUpdatedAt ?? null;
    const metaChanged =
      !prevMeta ||
      prevMeta.promptPrefix !== nextPromptPrefix ||
      prevMeta.lastUserMessageAt !== nextLastUserMessageAt ||
      prevMeta.lastReportedAt !== nextLastReportedAt ||
      prevMeta.lastReportedUpdatedAt !== nextLastReportedUpdatedAt;
    this.managedMeta.set(key, {
      managedAt: this.nowFn(),
      promptPrefix: nextPromptPrefix,
      lastUserMessageAt: nextLastUserMessageAt,
      lastReportedAt: nextLastReportedAt,
      lastReportedUpdatedAt: nextLastReportedUpdatedAt,
    });
    for (const k of this.managedMeta.keys()) {
      if (!this.handedOffSessions.has(k)) this.managedMeta.delete(k);
    }
    this.noteManagedMutation(key);
    return !hadManaged || removedReleased || metaChanged;
  }

  private markReleasedKey(key: string): boolean {
    const removedManaged = this.handedOffSessions.delete(key);
    this.managedMeta.delete(key);
    const hadReleased = this.releasedSessions.has(key);
    if (hadReleased) {
      this.releasedSessions.delete(key);
    }
    this.releasedSessions.add(key);
    this.capSet(this.releasedSessions);
    this.noteManagedMutation(key);
    return removedManaged || !hadReleased;
  }

  /**
   * Determines whether an idle managed session waking up represents a genuine direct user
   * takeover vs. an autonomous continuation (subagent callback, background shell completion,
   * or post-reload recovery where no new user message was sent).
   */
  private isNewDirectUserTurn(
    key: string,
    observed: { latestUserMessage?: string | null; lastUserMessageAt?: string | null },
  ): boolean {
    const meta = this.managedMeta.get(key);
    const latestPrefix = normalizePromptPrefix(observed.latestUserMessage);
    if (latestPrefix) {
      if (meta?.promptPrefix) {
        return latestPrefix !== meta.promptPrefix;
      }
      // If we observed a concrete user message text and had no stored prompt baseline,
      // treat it conservatively as a direct user turn.
      return true;
    }
    if (observed.lastUserMessageAt) {
      const observedMs = Date.parse(observed.lastUserMessageAt);
      if (meta?.lastUserMessageAt) {
        if (observed.lastUserMessageAt === meta.lastUserMessageAt) return false;
        const baselineMs = Date.parse(meta.lastUserMessageAt);
        if (Number.isFinite(observedMs) && Number.isFinite(baselineMs)) {
          return observedMs > baselineMs;
        }
      }
      if (meta?.managedAt && Number.isFinite(observedMs)) {
        // Only treat as a new direct user turn if the user message timestamp is strictly
        // newer than when Vesper started/refreshed management (allowing 2s clock skew).
        return observedMs > meta.managedAt + 2_000;
      }
    }
    // Neither a new user message text nor a newer lastUserMessageAt was observed
    // (e.g. api.agents.list() snapshots omit lastUserMessageAt, or a subagent/background
    // callback woke the parent without a new user message). Preserve managed ownership here;
    // pollNow() will verify the real timeline user_message on the next inspect.
    return false;
  }

  markHandedOff(
    hostId: string,
    agentId: string,
    meta?: { promptPrefix?: string | null; lastUserMessageAt?: string | null },
  ): void {
    if (this.disposed || !hostId || !agentId) return;
    const key = `${hostId}:${agentId}`;
    if (this.addManagedKey(key, meta)) {
      void this.persistManaged();
    }
  }

  unmarkHandedOff(hostId: string, agentId: string): void {
    if (!hostId || !agentId) return;
    const key = `${hostId}:${agentId}`;
    this.noteManagedMutation(key);
    this.managedMeta.delete(key);
    if (this.handedOffSessions.delete(key)) {
      void this.persistManaged();
    }
  }

  isSessionReleased(hostId: string, agentId: string): boolean {
    if (!hostId || !agentId) return false;
    return this.releasedSessions.has(`${hostId}:${agentId}`);
  }

  /**
   * Records that Vesper successfully received a clean completion report for a Vesper-dispatched
   * worker session (no-op if the user already took over / released the session).
   */
  markWorkerReported(
    hostId: string | undefined,
    agentId: string,
    opts?: { reportedAt?: number; workerUpdatedAt?: string | null },
  ): void {
    if (this.disposed || !hostId || !agentId) return;
    const key = `${hostId}:${agentId}`;
    if (this.releasedSessions.has(key)) return;
    const reportedAt = typeof opts?.reportedAt === "number" ? opts.reportedAt : this.nowFn();
    if (
      this.addManagedKey(key, {
        lastReportedAt: reportedAt,
        lastReportedUpdatedAt: opts?.workerUpdatedAt ?? null,
      })
    ) {
      void this.persistManaged();
    }
  }

  /**
   * Deterministic server-side eligibility gate for deferred autonomous worker archiving.
   * Ensures only Vesper-dispatched, un-taken-over, cleanly idle & reported sessions past
   * the cooling-off delay can ever be evaluated or autonomously archived.
   */
  getAutoArchiveEligibility(
    hostId: string,
    agentId: string,
    observed: {
      isDispatched: boolean;
      status: string;
      updatedAt: string;
      lastUserMessageAt?: string | null;
    },
    delayMs: number,
    nowMs = this.nowFn(),
  ): AutoArchiveEligibility {
    if (!hostId || !agentId) return { eligible: false, reason: "invalid_id" };
    if (!observed.isDispatched) return { eligible: false, reason: "not_dispatched" };
    const normalizedStatus = String(observed.status ?? "");
    if (normalizedStatus !== "idle" && normalizedStatus !== "closed") {
      return { eligible: false, reason: "not_idle" };
    }
    const key = `${hostId}:${agentId}`;
    if (this.releasedSessions.has(key)) {
      return { eligible: false, reason: "user_released" };
    }
    if (this.getUnseenDirectActivity(hostId, agentId)) {
      return { eligible: false, reason: "direct_user_activity" };
    }
    if (this.isLocalBotTurnActive(agentId) || this.tracked.has(key)) {
      return { eligible: false, reason: "active_round" };
    }
    if (
      this.handedOffSessions.has(key) &&
      this.isNewDirectUserTurn(key, { lastUserMessageAt: observed.lastUserMessageAt })
    ) {
      return { eligible: false, reason: "direct_user_turn" };
    }
    const updatedAtMs = Date.parse(observed.updatedAt);
    if (!Number.isFinite(updatedAtMs)) {
      return { eligible: false, reason: "invalid_timestamp" };
    }
    const meta = this.managedMeta.get(key);
    const reportedAt = typeof meta?.lastReportedAt === "number" ? meta.lastReportedAt : null;
    const anchorMs = reportedAt !== null ? Math.max(reportedAt, updatedAtMs) : updatedAtMs;
    const idleMs = Math.max(0, nowMs - anchorMs);
    if (idleMs < Math.max(0, delayMs)) {
      return {
        eligible: false,
        reason: "within_grace_period",
        reportedAt,
        idleMinutes: Math.max(0, Math.round(idleMs / 60_000)),
      };
    }
    return {
      eligible: true,
      reportedAt,
      idleMinutes: Math.max(1, Math.round(idleMs / 60_000)),
    };
  }

  /**
   * Returns true when a session is persisted as Vesper-managed AND the observed user turn
   * metadata does NOT indicate a newer direct user message (e.g. a local managed worker
   * waking up from a delegated subagent callback after a plugin reload).
   */
  isManagedForAutonomousCompletion(
    hostId: string | undefined,
    agentId: string,
    observed?: { latestUserMessage?: string | null; lastUserMessageAt?: string | null },
  ): boolean {
    if (!hostId || !agentId) return false;
    const key = `${hostId}:${agentId}`;
    if (!this.handedOffSessions.has(key) || this.releasedSessions.has(key)) return false;
    return !this.isNewDirectUserTurn(key, observed ?? {});
  }

  async ensureReady(): Promise<void> {
    await this.ensureLoaded();
  }

  /**
   * Reloads managed-sessions.json and tracked-workers.json from disk after a host migration
   * import so the live daemon immediately honors migrated ownership without requiring a restart.
   */
  async reloadFromDisk(): Promise<void> {
    await this.flush();
    this.tracked.clear();
    this.handedOffSessions.clear();
    this.releasedSessions.clear();
    this.managedMeta.clear();
    this.mutatedManagedKeys.clear();
    this.managedLoadSettled = false;
    this.loadPromise = null;
    await this.ensureLoaded();
    if (!this.disposed && this.tracked.size > 0) {
      this.ensureTimer();
    }
  }

  /**
   * Releases a session back to direct user control: unmarks explicit handoff,
   * records manual release (preventing stale label re-adoption), clears any in-flight
   * local Bot turn, and downgrades any in-flight remote tracked round to "external".
   */
  releaseSession(hostId: string, agentId: string): void {
    if (!agentId) return;
    const key = `${hostId}:${agentId}`;
    const managedChanged = this.markReleasedKey(key);
    this.activeLocalBotTurns.delete(agentId);
    const existing = this.tracked.get(key);
    if (existing && existing.source !== "external") {
      existing.source = "external";
      void this.persist();
    } else if (managedChanged) {
      void this.persistManaged();
    }
  }

  /**
   * Instant real-time ownership check invoked when the client observes a session become
   * active (running/initializing) or receive a new user message. If there is no active
   * Bot-initiated round (or a mid-round direct user prompt is detected), immediately
   * releases the session so the composer pill flips without waiting for background polls.
   */
  reconcileActiveSession(input: {
    hostId: string;
    isLocal: boolean;
    agentId: string;
    status?: string;
    latestUserMessage?: string;
  }): { managed: boolean; changed: boolean } {
    const key = `${input.hostId}:${input.agentId}`;
    const wasManaged =
      this.handedOffSessions.has(key) ||
      (input.isLocal && this.isLocalBotTurnActive(input.agentId)) ||
      (this.tracked.get(key)?.source !== "external" && this.tracked.has(key));

    const isRunningNow =
      input.status === "running" ||
      input.status === "initializing" ||
      input.status === "waiting";
    if (!isRunningNow) {
      return { managed: wasManaged, changed: false };
    }

    if (input.isLocal) {
      this.pruneExpiredLocalTurns();
      const localTurn = this.activeLocalBotTurns.get(input.agentId);
      if (!localTurn) {
        if (
          this.handedOffSessions.has(key) &&
          !this.isNewDirectUserTurn(key, { latestUserMessage: input.latestUserMessage })
        ) {
          return { managed: true, changed: false };
        }
        this.releaseSession(input.hostId, input.agentId);
        return { managed: false, changed: wasManaged };
      }
      const latestUserPrefix = normalizePromptPrefix(input.latestUserMessage);
      if (
        localTurn.dispatchedPromptPrefix &&
        latestUserPrefix &&
        latestUserPrefix !== localTurn.dispatchedPromptPrefix
      ) {
        this.releaseSession(input.hostId, input.agentId);
        return { managed: false, changed: true };
      }
      return { managed: true, changed: false };
    }

    const tracked = this.tracked.get(key);
    if (!tracked || tracked.source === "external") {
      if (
        !tracked &&
        this.handedOffSessions.has(key) &&
        !this.isNewDirectUserTurn(key, { latestUserMessage: input.latestUserMessage })
      ) {
        return { managed: true, changed: false };
      }
      this.releaseSession(input.hostId, input.agentId);
      return { managed: false, changed: wasManaged };
    }

    const latestUserPrefix = normalizePromptPrefix(input.latestUserMessage);
    if (
      tracked.dispatchedPromptPrefix &&
      latestUserPrefix &&
      latestUserPrefix !== tracked.dispatchedPromptPrefix &&
      (!tracked.baselineUserText || latestUserPrefix !== tracked.baselineUserText)
    ) {
      this.releaseSession(input.hostId, input.agentId);
      return { managed: false, changed: true };
    }

    return { managed: true, changed: false };
  }

  /**
   * Returns `${hostId}:${agentId}` keys for all sessions currently managed by Personal Bot
   * (active Bot-dispatched rounds + explicitly handed-off sessions).
   */
  listManagedSessionKeys(localHostId?: string): string[] {
    this.pruneExpiredLocalTurns();
    const keys = new Set<string>(this.handedOffSessions);
    for (const [key, entry] of this.tracked.entries()) {
      if (entry.source !== "external") {
        keys.add(key);
      }
    }
    if (localHostId) {
      for (const agentId of this.activeLocalBotTurns.keys()) {
        keys.add(`${localHostId}:${agentId}`);
      }
    }
    return [...keys];
  }

  /**
   * Marks an in-flight turn on a local worker as initiated by Personal Bot (via
   * personal_bot_dispatch or personal_bot_message_worker) so local lifecycle hooks
   * distinguish Bot-owned rounds from later direct user chat in the same session.
   */
  markLocalBotTurn(
    agentId: string,
    botAgentId: string,
    options?: string | { localHostId?: string; dispatchedPrompt?: string | null },
  ): void {
    if (this.disposed || !agentId || !botAgentId) return;
    this.pruneExpiredLocalTurns();
    const opts = typeof options === "string" ? { localHostId: options } : options;
    this.activeLocalBotTurns.set(agentId, {
      botAgentId,
      startedAt: this.nowFn(),
      dispatchedPromptPrefix: normalizePromptPrefix(opts?.dispatchedPrompt),
    });
    if (opts?.localHostId) {
      const key = `${opts.localHostId}:${agentId}`;
      if (this.addManagedKey(key, { promptPrefix: opts.dispatchedPrompt, resetReported: true })) {
        void this.persistManaged();
      }
    }
  }

  clearLocalBotTurn(agentId: string): void {
    this.activeLocalBotTurns.delete(agentId);
  }

  isLocalBotTurnActive(agentId: string): boolean {
    this.pruneExpiredLocalTurns();
    return this.activeLocalBotTurns.has(agentId);
  }

  consumeLocalBotTurn(agentId: string): { botAgentId: string; startedAt: number } | null {
    this.pruneExpiredLocalTurns();
    const entry = this.activeLocalBotTurns.get(agentId) ?? null;
    if (entry) this.activeLocalBotTurns.delete(agentId);
    return entry;
  }

  private pruneExpiredLocalTurns(): void {
    const now = this.nowFn();
    for (const [id, entry] of this.activeLocalBotTurns.entries()) {
      if (now - entry.startedAt > TRACK_EXPIRE_MS) {
        this.activeLocalBotTurns.delete(id);
      }
    }
  }

  /**
   * Silently records the latest completed turn of a user-driven direct session (deduped to
   * 1 entry per session) so Personal Bot stays aware of fresh direct progress without waking
   * the Commander LLM or polluting the chat timeline with stale next-step prompts.
   */
  recordDirectActivity(item: RecentDirectActivity): void {
    if (this.disposed || !item.agentId) return;
    const now = this.nowFn();
    const key = `${item.hostId || "local"}:${item.agentId}`;
    // User completed a direct turn in this session -> yield managed state back to manual
    if (this.markReleasedKey(key)) {
      void this.persistManaged();
    }
    this.recentDirectActivity.set(key, {
      item: {
        ...item,
        summary: item.summary ? item.summary.trim().slice(0, 220) : undefined,
      },
      recordedAt: now,
    });
    for (const [k, v] of this.recentDirectActivity.entries()) {
      if (now - v.recordedAt > DIRECT_ACTIVITY_EXPIRE_MS) {
        this.recentDirectActivity.delete(k);
      }
    }
    if (this.recentDirectActivity.size > MAX_DIRECT_ACTIVITY_ENTRIES) {
      const oldest = [...this.recentDirectActivity.entries()]
        .sort((a, b) => a[1].recordedAt - b[1].recordedAt)
        .slice(0, this.recentDirectActivity.size - MAX_DIRECT_ACTIVITY_ENTRIES);
      for (const [k] of oldest) {
        this.recentDirectActivity.delete(k);
      }
    }
  }

  listRecentDirectActivity(limit = 10): RecentDirectActivity[] {
    const now = this.nowFn();
    for (const [k, v] of this.recentDirectActivity.entries()) {
      if (now - v.recordedAt > DIRECT_ACTIVITY_EXPIRE_MS) {
        this.recentDirectActivity.delete(k);
      }
    }
    return [...this.recentDirectActivity.values()]
      .sort((a, b) => b.recordedAt - a.recordedAt)
      .slice(0, Math.max(1, limit))
      .map((v) => v.item);
  }

  /**
   * Marks that Personal Bot has inspected or explicitly sent to this worker at the current time,
   * acknowledging any prior direct user activity so subsequent follow-ups aren't blocked.
   */
  markInspected(hostId: string | undefined, agentId: string): void {
    if (this.disposed || !agentId) return;
    const key = `${hostId || "local"}:${agentId}`;
    const now = this.nowFn();
    this.inspectedAtByAgent.set(key, now);
    // Bounded over long uptimes: an inspect mark older than the direct-activity window can
    // never suppress a (non-expired) activity record, so dropping it is behavior-preserving.
    if (this.inspectedAtByAgent.size > MAX_INSPECTED_MARKS) {
      for (const [k, at] of this.inspectedAtByAgent) {
        if (now - at > DIRECT_ACTIVITY_EXPIRE_MS) this.inspectedAtByAgent.delete(k);
      }
    }
  }

  clearDirectActivity(hostId: string | undefined, agentId: string): void {
    if (!agentId) return;
    const key = `${hostId || "local"}:${agentId}`;
    this.recentDirectActivity.delete(key);
  }

  /**
   * Returns a direct user activity record if the user chatted directly in this session AFTER
   * Personal Bot last inspected/messaged it (used by the pre-write conflict guard).
   */
  getUnseenDirectActivity(
    hostId: string | undefined,
    agentId: string,
  ): RecentDirectActivity | null {
    if (!agentId) return null;
    const now = this.nowFn();
    const key = `${hostId || "local"}:${agentId}`;
    const entry = this.recentDirectActivity.get(key);
    if (!entry) return null;
    if (now - entry.recordedAt > DIRECT_ACTIVITY_EXPIRE_MS) {
      this.recentDirectActivity.delete(key);
      return null;
    }
    const inspectedAt = this.inspectedAtByAgent.get(key) ?? 0;
    return entry.recordedAt > inspectedAt ? entry.item : null;
  }

  private noteManagedMutation(key: string): void {
    if (!this.managedLoadSettled) this.mutatedManagedKeys.add(key);
  }

  private ensureLoaded(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      // 1. Load persisted managed/released session ownership first so plugin reloads
      //    never drop idle Bot-dispatched or explicitly handed-off sessions (and never
      //    re-adopt manually released sessions).
      try {
        const rawManaged = await fs.readFile(this.managedStoragePath, "utf8");
        const parsedManaged = JSON.parse(rawManaged) as unknown;
        if (parsedManaged && typeof parsedManaged === "object" && !Array.isArray(parsedManaged)) {
          const rec = parsedManaged as {
            managed?: unknown;
            released?: unknown;
            meta?: Record<string, unknown>;
          };
          if (Array.isArray(rec.released)) {
            for (const item of rec.released) {
              if (typeof item !== "string" || !item.trim()) continue;
              if (!this.mutatedManagedKeys.has(item)) {
                this.releasedSessions.add(item);
              }
            }
            this.capSet(this.releasedSessions);
          }
          if (Array.isArray(rec.managed)) {
            for (const item of rec.managed) {
              if (typeof item !== "string" || !item.trim()) continue;
              if (!this.mutatedManagedKeys.has(item) && !this.releasedSessions.has(item)) {
                this.handedOffSessions.add(item);
              }
            }
            this.capSet(this.handedOffSessions);
          }
          if (rec.meta && typeof rec.meta === "object" && !Array.isArray(rec.meta)) {
            for (const [k, v] of Object.entries(rec.meta)) {
              if (!this.handedOffSessions.has(k) || this.mutatedManagedKeys.has(k)) continue;
              if (!v || typeof v !== "object") continue;
              const m = v as Partial<ManagedSessionMeta>;
              this.managedMeta.set(k, {
                managedAt: typeof m.managedAt === "number" ? m.managedAt : this.nowFn(),
                promptPrefix: typeof m.promptPrefix === "string" ? m.promptPrefix : null,
                lastUserMessageAt:
                  typeof m.lastUserMessageAt === "string" ? m.lastUserMessageAt : null,
                lastReportedAt:
                  typeof m.lastReportedAt === "number" ? m.lastReportedAt : null,
                lastReportedUpdatedAt:
                  typeof m.lastReportedUpdatedAt === "string" ? m.lastReportedUpdatedAt : null,
              });
            }
          }
        }
      } catch {
        // No persisted managed-sessions.json yet
      }

      // 2. Load active tracked remote worker rounds.
      try {
        const raw = await fs.readFile(this.storagePath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return;
        const now = this.nowFn();
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const entry = item as Partial<TrackedRemoteWorker>;
          if (!entry.hostId || !entry.agentId || !entry.botAgentId) continue;
          if (entry.startedAt && now - entry.startedAt > TRACK_EXPIRE_MS) continue;
          const key = `${entry.hostId}:${entry.agentId}`;
          const source = entry.source === "external" ? "external" : "dispatched";
          // Preserve fresher in-memory entries (e.g. track() called right after boot).
          if (!this.tracked.has(key)) {
            this.tracked.set(key, {
              hostId: entry.hostId,
              hostLabel: entry.hostLabel || entry.hostId,
              workspaceId: entry.workspaceId || "",
              workspaceName: entry.workspaceName || entry.workspaceId || "workspace",
              projectName: entry.projectName ?? null,
              agentId: entry.agentId,
              botAgentId: entry.botAgentId,
              taskTitle: entry.taskTitle || `Task ${entry.agentId.slice(0, 7)}`,
              riskLevel: entry.riskLevel ?? "medium",
              provider: entry.provider || "",
              source,
              lastStatus: entry.lastStatus || "running",
              lastPermissionCount: entry.lastPermissionCount ?? 0,
              startedAt: entry.startedAt || now,
              roundId: entry.roundId || `restored-${entry.agentId.slice(0, 8)}`,
              // Legacy entries without observedRunning were already running before restart.
              observedRunning:
                typeof entry.observedRunning === "boolean" ? entry.observedRunning : true,
              baselineUpdatedAt: entry.baselineUpdatedAt ?? null,
              baselineAssistantText: entry.baselineAssistantText ?? null,
              baselineUserText: entry.baselineUserText ?? null,
              dispatchedPromptPrefix: entry.dispatchedPromptPrefix ?? null,
              terminalCardSentForRound: entry.terminalCardSentForRound ?? null,
              pendingNeedsInputWakeKey: entry.pendingNeedsInputWakeKey ?? null,
              lastDelegatedActivityAt:
                typeof entry.lastDelegatedActivityAt === "number"
                  ? entry.lastDelegatedActivityAt
                  : null,
              lastDelegatedParentUpdatedAt:
                typeof entry.lastDelegatedParentUpdatedAt === "string"
                  ? entry.lastDelegatedParentUpdatedAt
                  : null,
            });
          }
          // Ensure restored in-flight Bot-dispatched rounds stay in handedOffSessions so
          // finishing the round does not drop Vesper management after a plugin reload.
          if (
            source !== "external" &&
            !this.mutatedManagedKeys.has(key) &&
            !this.releasedSessions.has(key)
          ) {
            this.handedOffSessions.add(key);
            if (!this.managedMeta.has(key)) {
              this.managedMeta.set(key, {
                managedAt: entry.startedAt || now,
                promptPrefix: entry.dispatchedPromptPrefix ?? null,
                lastUserMessageAt: null,
              });
            }
          }
        }
        this.capSet(this.handedOffSessions);
        if (!this.disposed && this.tracked.size > 0) {
          this.ensureTimer();
        }
      } catch {
        // No persisted tracked workers yet
      }
    })().finally(() => {
      this.managedLoadSettled = true;
      this.mutatedManagedKeys.clear();
    });
    return this.loadPromise;
  }

  private async writeManagedFile(): Promise<void> {
    await fs.mkdir(path.dirname(this.managedStoragePath), { recursive: true });
    const metaObj: Record<string, ManagedSessionMeta> = {};
    for (const key of this.handedOffSessions) {
      const m = this.managedMeta.get(key);
      if (m) metaObj[key] = m;
    }
    const payload = JSON.stringify(
      {
        managed: [...this.handedOffSessions],
        released: [...this.releasedSessions],
        meta: metaObj,
      },
      null,
      2,
    );
    const tmp = `${this.managedStoragePath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmp, payload, "utf8");
    await fs.rename(tmp, this.managedStoragePath);
  }

  private persistManaged(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const run = async () => {
      await this.ensureLoaded();
      if (this.disposed) return;
      try {
        await this.writeManagedFile();
      } catch {
        // Best-effort persistence
      }
    };
    this.persistChain = this.persistChain.catch(() => undefined).then(run);
    return this.persistChain;
  }

  private persist(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const run = async () => {
      await this.ensureLoaded();
      if (this.disposed) return;
      try {
        await fs.mkdir(path.dirname(this.storagePath), { recursive: true });
        const data = JSON.stringify([...this.tracked.values()], null, 2);
        const tmp = `${this.storagePath}.${crypto.randomUUID()}.tmp`;
        await fs.writeFile(tmp, data, "utf8");
        await fs.rename(tmp, this.storagePath);
        await this.writeManagedFile();
      } catch {
        // Best-effort persistence
      }
    };
    this.persistChain = this.persistChain.catch(() => undefined).then(run);
    return this.persistChain;
  }

  async flush(): Promise<void> {
    await this.ensureLoaded();
    await this.persistChain;
  }

  attachPaseo(paseo: PaseoApi): void {
    if (this.disposed) return;
    this.livePaseo = paseo;
    this.ensureAmbientTimer();
    void this.ensureLoaded().then(() => {
      if (!this.disposed && this.tracked.size > 0) {
        this.ensureTimer();
      }
    });
  }

  private ensureAmbientTimer(): void {
    if (
      this.disposed ||
      this.ambientTimer ||
      this.ambientReconcileIntervalMs <= 0 ||
      !this.reconcileRunningFn
    ) {
      return;
    }
    this.ambientTimer = setInterval(() => {
      if (this.disposed || this.polling || !this.livePaseo) return;
      if (!this.bridge.hasClientBridge()) return;
      void this.reconcileAndPoll();
    }, this.ambientReconcileIntervalMs);
  }

  private scheduleReconnectReconcile(paseo: PaseoApi): void {
    this.attachPaseo(paseo);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed) return;
      void this.reconcileAndPoll();
    }, this.reconnectDelayMs);
  }

  /**
   * Called whenever a client host-bridge subscribes/reconnects so any remote worker
   * that completed while the bridge or plugin was restarting gets reconciled right away.
   */
  onBridgeConnected(paseo: PaseoApi): void {
    this.scheduleReconnectReconcile(paseo);
  }

  /**
   * Called whenever app-bridge host registrations update (e.g. a remote host comes back
   * online after a transient disconnect or plugin reload).
   */
  onHostsUpdated(paseo: PaseoApi): void {
    this.scheduleReconnectReconcile(paseo);
  }

  async reconcileAndPoll(): Promise<void> {
    if (this.disposed || !this.livePaseo) return;
    await this.ensureLoaded();
    if (this.reconcileRunningFn) {
      try {
        const observed = await this.reconcileRunningFn(this.livePaseo);
        if (observed.length > 0) {
          this.adoptRunningWorkers(observed);
        }
      } catch {
        // Best-effort discovery
      }
    }
    if (this.tracked.size > 0) {
      this.ensureTimer();
      await this.pollNow();
    }
  }

  /**
   * Registers or re-activates completion tracking for a remote worker (both initial
   * personal_bot_dispatch and subsequent personal_bot_message_worker rounds).
   */
  track(worker: TrackRemoteWorkerInput): void {
    if (this.disposed) return;
    const key = `${worker.hostId}:${worker.agentId}`;
    const prev = this.tracked.get(key);
    const now = this.nowFn();
    this.addManagedKey(key, { promptPrefix: worker.dispatchedPrompt, resetReported: true });
    this.tracked.set(key, {
      hostId: worker.hostId,
      hostLabel: worker.hostLabel || prev?.hostLabel || worker.hostId,
      workspaceId: worker.workspaceId || prev?.workspaceId || "",
      workspaceName:
        worker.workspaceName || prev?.workspaceName || worker.workspaceId || "workspace",
      projectName: worker.projectName ?? prev?.projectName ?? null,
      agentId: worker.agentId,
      botAgentId: worker.botAgentId || prev?.botAgentId || "",
      taskTitle: worker.taskTitle || prev?.taskTitle || `Task ${worker.agentId.slice(0, 7)}`,
      riskLevel: worker.riskLevel ?? prev?.riskLevel ?? "medium",
      provider: worker.provider || prev?.provider || "",
      source: "dispatched",
      lastStatus: "running",
      lastPermissionCount: 0,
      startedAt: now,
      roundId: crypto.randomUUID(),
      observedRunning: worker.observedRunning ?? false,
      baselineUpdatedAt: worker.baselineUpdatedAt ?? null,
      baselineAssistantText: worker.baselineAssistantText
        ? worker.baselineAssistantText.slice(0, 400)
        : null,
      baselineUserText: normalizePromptPrefix(worker.baselineUserText),
      dispatchedPromptPrefix: normalizePromptPrefix(worker.dispatchedPrompt),
      terminalCardSentForRound: null,
      pendingNeedsInputWakeKey: null,
      lastDelegatedActivityAt: null,
      lastDelegatedParentUpdatedAt: null,
    });
    this.ensureTimer();
    void this.persist();
  }

  untrack(hostId: string, agentId: string): void {
    if (!hostId || !agentId) return;
    const key = `${hostId}:${agentId}`;
    if (this.tracked.delete(key)) {
      this.stopTimerIfEmpty();
      void this.persist();
    }
  }

  /**
   * Self-healing adoption: if an overview/reconcile discovers an active running or
   * needs_input remote worker labeled as dispatched by Personal Bot that is missing
   * from tracked state (e.g. continued prior to upgrade or missing from disk), adopt it
   * without touching already-idle historical workers.
   */
  adoptRunningWorkers(workers: readonly ObservedRemoteWorker[]): void {
    if (this.disposed) return;
    let added = false;
    const now = this.nowFn();
    for (const w of workers) {
      if (w.status !== "running" && w.status !== "needs_input") continue;
      if (!w.hostId || !w.agentId || !w.botAgentId) continue;
      const key = `${w.hostId}:${w.agentId}`;
      if (this.tracked.has(key)) continue;
      let adoptedSource = w.source ?? "dispatched";
      if (adoptedSource === "external") {
        // If this session is ALREADY managed by Vesper and woke up WITHOUT a new direct
        // user message (e.g. a subagent callback, background shell wakeup, or post-reload
        // recovery while child subagents are still running), preserve Vesper ownership!
        if (
          this.handedOffSessions.has(key) &&
          !this.isNewDirectUserTurn(key, { lastUserMessageAt: w.lastUserMessageAt })
        ) {
          adoptedSource = "dispatched";
        } else {
          // Genuine untracked user turn -> immediately clear any stale handed-off badge.
          this.markReleasedKey(key);
        }
      } else {
        this.addManagedKey(key, { lastUserMessageAt: w.lastUserMessageAt });
      }
      const savedMeta = adoptedSource === "dispatched" ? this.managedMeta.get(key) : undefined;
      this.tracked.set(key, {
        hostId: w.hostId,
        hostLabel: w.hostLabel || w.hostId,
        workspaceId: w.workspaceId || "",
        workspaceName: w.workspaceName || w.workspaceId || "workspace",
        projectName: w.projectName ?? null,
        agentId: w.agentId,
        botAgentId: w.botAgentId,
        taskTitle: w.taskTitle || `Task ${w.agentId.slice(0, 7)}`,
        riskLevel: w.riskLevel ?? "medium",
        provider: w.provider || "",
        source: adoptedSource,
        lastStatus: w.status,
        lastPermissionCount: 0,
        startedAt: now,
        roundId: crypto.randomUUID(),
        observedRunning: true,
        baselineUpdatedAt: null,
        baselineAssistantText: null,
        dispatchedPromptPrefix: savedMeta?.promptPrefix ?? null,
        terminalCardSentForRound: null,
        pendingNeedsInputWakeKey: null,
      });
      added = true;
    }
    if (added) {
      this.ensureTimer();
      void this.persist();
    }
  }

  private ensureTimer(): void {
    if (this.disposed || this.timer || this.tracked.size === 0) return;
    this.timer = setInterval(() => {
      // A periodic tick landing mid-poll is simply skipped (the next tick follows the normal
      // cadence). Only explicit pollNow() triggers request an immediate follow-up re-poll,
      // so slow inspects of many workers can't turn the monitor into a continuous busy loop.
      if (this.polling) return;
      void this.pollNow();
    }, this.pollIntervalMs);
  }

  private stopTimerIfEmpty(): void {
    if (this.tracked.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollNow(): Promise<void> {
    if (this.disposed) return;
    await this.ensureLoaded();
    if (this.disposed || !this.livePaseo || this.tracked.size === 0) return;
    if (this.polling) {
      this.repollRequested = true;
      return;
    }

    this.polling = true;
    let mutated = false;
    try {
      const settings = await this.readSettings();
      const now = this.nowFn();

      for (const [key, entry] of [...this.tracked.entries()]) {
        if (this.disposed) break;
        if (now - entry.startedAt > TRACK_EXPIRE_MS) {
          this.tracked.delete(key);
          mutated = true;
          continue;
        }

        const detail = await this.inspectWorkerFn(this.livePaseo, this.bridge, {
          hostQuery: entry.hostId,
          agentId: entry.agentId,
          maxChars: 1_200,
          messageLimit: 6,
        }).catch(() => null);

        if (!detail) continue;

        // Re-check that entry wasn't replaced mid-poll by a newer track() call.
        const current = this.tracked.get(key);
        if (!current || current.roundId !== entry.roundId) continue;

        const record = detail as Record<string, unknown>;
        if (record.archivedAt || isDelegatedSubagent(record)) {
          this.tracked.delete(key);
          this.handedOffSessions.delete(key);
          this.noteManagedMutation(key);
          mutated = true;
          continue;
        }

        // Backfill missing metadata when follow-up pre-inspect had partial info.
        const labels =
          record.labels && typeof record.labels === "object"
            ? (record.labels as Record<string, unknown>)
            : {};
        if (!entry.workspaceId && typeof record.workspaceId === "string" && record.workspaceId) {
          entry.workspaceId = record.workspaceId;
          mutated = true;
        }
        if (
          (!entry.workspaceName || entry.workspaceName === "workspace") &&
          typeof record.cwd === "string" &&
          record.cwd
        ) {
          entry.workspaceName = basenameLike(record.cwd) || entry.workspaceName;
          mutated = true;
        }
        if (
          entry.taskTitle.startsWith("Task ") &&
          (typeof labels[BOT_TASK_TITLE_LABEL] === "string" || typeof record.title === "string")
        ) {
          const resolvedTitle =
            (typeof labels[BOT_TASK_TITLE_LABEL] === "string"
              ? labels[BOT_TASK_TITLE_LABEL]
              : typeof record.title === "string"
                ? record.title
                : "") || "";
          if (resolvedTitle.trim()) {
            entry.taskTitle = resolvedTitle.trim();
            mutated = true;
          }
        }
        if (
          !entry.provider &&
          typeof record.provider === "string" &&
          record.provider.trim()
        ) {
          entry.provider =
            typeof record.model === "string" && record.model.trim()
              ? `${record.provider}/${record.model}`
              : record.provider;
          mutated = true;
        }
        const labelRisk = labels[BOT_RISK_LEVEL_LABEL];
        if (labelRisk === "low" || labelRisk === "medium" || labelRisk === "high") {
          entry.riskLevel = labelRisk;
        }

        const rawStatus = String(record.status ?? "idle");
        const workspaceIndicator =
          typeof record.workspaceIndicator === "string" ? record.workspaceIndicator : "";
        const isWaitingStatus = rawStatus === "waiting" || workspaceIndicator === "waiting";
        const requiresAttention = Boolean(record.requiresAttention);
        const attentionReason = String(record.attentionReason ?? "");
        const pendingPermissions = Number(record.pendingPermissions ?? 0);
        const activeSubagentCount = Number(record.activeSubagentCount ?? 0);
        const backgroundWorkCount = Number(record.backgroundWorkCount ?? 0);
        const hasPendingDelegatedWork =
          activeSubagentCount > 0 || backgroundWorkCount > 0 || isWaitingStatus;
        const latestSubagentUpdatedAt =
          typeof record.latestSubagentUpdatedAt === "string" &&
          record.latestSubagentUpdatedAt.trim()
            ? record.latestSubagentUpdatedAt.trim()
            : null;
        const remoteUpdatedAt =
          typeof record.updatedAt === "string" && record.updatedAt.trim()
            ? record.updatedAt.trim()
            : null;
        if (hasPendingDelegatedWork) {
          entry.lastDelegatedActivityAt = now;
          entry.lastDelegatedParentUpdatedAt = remoteUpdatedAt;
        }
        const pendingSubagentCallback = hasPendingSubagentCallback(
          remoteUpdatedAt,
          latestSubagentUpdatedAt,
          now,
          this.subagentCallbackGraceMs,
        );
        const parentAdvancedSinceDelegated = Boolean(
          remoteUpdatedAt &&
            entry.lastDelegatedParentUpdatedAt &&
            remoteUpdatedAt !== entry.lastDelegatedParentUpdatedAt &&
            Date.parse(remoteUpdatedAt) > Date.parse(entry.lastDelegatedParentUpdatedAt),
        );
        const waitingPostSubagentSettle =
          typeof entry.lastDelegatedActivityAt === "number" &&
          now - entry.lastDelegatedActivityAt < this.subagentSettleGraceMs &&
          !parentAdvancedSinceDelegated;
        const recentMessages = Array.isArray(record.recentMessages)
          ? (record.recentMessages as Array<{ type?: string; text?: string }>)
          : [];

        const lastMessageType =
          recentMessages.length > 0 ? recentMessages[recentMessages.length - 1]?.type : undefined;
        const latestUser = [...recentMessages]
          .reverse()
          .find(
            (m) => m.type === "user_message" && typeof m.text === "string" && m.text.trim(),
          )
          ?.text?.trim();
        const latestUserPrefix = normalizePromptPrefix(latestUser);
        // Mid-round user takeover detection: if the user directly typed a new prompt inside a
        // Bot-dispatched worker (different from both Bot's dispatched prompt and pre-prompt user
        // text), gracefully yield ownership to the user so Bot stops interrupting with stale reports.
        if (
          entry.source !== "external" &&
          entry.dispatchedPromptPrefix &&
          latestUserPrefix &&
          latestUserPrefix !== entry.dispatchedPromptPrefix &&
          (!entry.baselineUserText || latestUserPrefix !== entry.baselineUserText)
        ) {
          entry.source = "external";
          this.markReleasedKey(key);
          mutated = true;
        } else if (entry.source !== "external" && this.handedOffSessions.has(key)) {
          const observedUserAt =
            typeof record.lastUserMessageAt === "string" ? record.lastUserMessageAt : null;
          const prevMeta = this.managedMeta.get(key);
          const nextPromptPrefix =
            prevMeta?.promptPrefix ?? entry.dispatchedPromptPrefix ?? latestUserPrefix ?? null;
          const nextUserAt = observedUserAt ?? prevMeta?.lastUserMessageAt ?? null;
          if (
            !prevMeta ||
            prevMeta.promptPrefix !== nextPromptPrefix ||
            prevMeta.lastUserMessageAt !== nextUserAt
          ) {
            this.managedMeta.set(key, {
              managedAt: prevMeta?.managedAt ?? entry.startedAt,
              promptPrefix: nextPromptPrefix,
              lastUserMessageAt: nextUserAt,
            });
            if (!entry.dispatchedPromptPrefix && nextPromptPrefix) {
              entry.dispatchedPromptPrefix = nextPromptPrefix;
            }
            mutated = true;
          }
        }
        const latestAssistant = [...recentMessages]
          .reverse()
          .find(
            (m) =>
              m.type === "assistant_message" && typeof m.text === "string" && m.text.trim(),
          )
          ?.text?.trim();
        const summary = latestAssistant ? latestAssistant.slice(0, 260) : undefined;
        const wakeExcerpt = formatWorkerWakeSnippet(latestAssistant);
        const wakeSummary = wakeExcerpt.snippet;

        let nextStatus: DispatchCardStatus;
        if (
          pendingPermissions > 0 ||
          (requiresAttention && attentionReason === "permission")
        ) {
          nextStatus = "needs_input";
          if (!entry.observedRunning) {
            entry.observedRunning = true;
            mutated = true;
          }
        } else if (
          rawStatus === "running" ||
          rawStatus === "initializing" ||
          rawStatus === "waiting" ||
          (rawStatus !== "error" &&
            (hasPendingDelegatedWork || pendingSubagentCallback || waitingPostSubagentSettle))
        ) {
          nextStatus = "running";
          if (!entry.observedRunning) {
            entry.observedRunning = true;
            mutated = true;
          }
        } else if (rawStatus === "error") {
          nextStatus = "failed";
        } else {
          // Guard against stale pre-prompt idle snapshots right after message_worker or dispatch.
          let isStaleIdle = false;
          if (!entry.observedRunning) {
            if (entry.baselineUpdatedAt) {
              if (remoteUpdatedAt && remoteUpdatedAt === entry.baselineUpdatedAt) {
                isStaleIdle = true;
              } else if (
                lastMessageType === "user_message" &&
                now - entry.startedAt < this.startupGraceMs
              ) {
                isStaleIdle = true;
              } else if (!remoteUpdatedAt && now - entry.startedAt < this.startupGraceMs) {
                isStaleIdle = true;
              } else {
                const assistantChanged =
                  Boolean(latestAssistant) &&
                  latestAssistant!.slice(0, 400) !== (entry.baselineAssistantText ?? "");
                const finishedSignaled =
                  (requiresAttention && attentionReason === "finished") ||
                  lastMessageType === "assistant_message";
                if (
                  !assistantChanged &&
                  !finishedSignaled &&
                  now - entry.startedAt < this.startupGraceMs
                ) {
                  isStaleIdle = true;
                }
              }
            } else if (
              (lastMessageType === "user_message" || (!latestAssistant && !requiresAttention)) &&
              now - entry.startedAt < this.startupGraceMs
            ) {
              isStaleIdle = true;
            }
          }
          nextStatus = isStaleIdle ? "running" : "completed";
        }

        if (nextStatus === "running") {
          if (entry.lastStatus !== "running" || entry.lastPermissionCount !== 0 || entry.pendingNeedsInputWakeKey) {
            entry.lastStatus = "running";
            entry.lastPermissionCount = 0;
            entry.pendingNeedsInputWakeKey = null;
            mutated = true;
          }
          continue;
        }

        const eventKey = `${entry.roundId}:${remoteUpdatedAt ?? nextStatus}:${pendingPermissions}`;

        const isExternal = entry.source === "external";

        // Only resolve routing on ticks that will actually emit a card / wake below. A worker
        // parked in needs_input (or awaiting a wake retry) otherwise re-ran the multi-RPC
        // project resolution every poll for up to TRACK_EXPIRE_MS.
        const willEmitThisTick =
          nextStatus === "needs_input"
            ? nextStatus !== entry.lastStatus ||
              pendingPermissions !== entry.lastPermissionCount ||
              Boolean(entry.pendingNeedsInputWakeKey)
            : nextStatus !== entry.lastStatus ||
              entry.terminalCardSentForRound === entry.roundId;

        // Auto-route managed worker reports into their project's dedicated Vesper thread
        // (creating the project thread on demand when needed).
        if (!isExternal && willEmitThisTick && this.resolveReportBotAgentIdFn) {
          const routedBotId = await this.resolveReportBotAgentIdFn(
            this.livePaseo,
            settings,
            entry,
            typeof record.cwd === "string" ? record.cwd : null,
          ).catch(() => null);
          if (routedBotId && routedBotId !== entry.botAgentId) {
            entry.botAgentId = routedBotId;
            mutated = true;
          }
        }

        if (nextStatus === "needs_input") {
          const statusChanged = nextStatus !== entry.lastStatus;
          const permChanged = pendingPermissions !== entry.lastPermissionCount;
          const retryingWake = Boolean(entry.pendingNeedsInputWakeKey);
          const allPendingAreQuestions = Boolean(record.allPendingAreQuestions);

          if (!statusChanged && !permChanged && !retryingWake) continue;

          if (statusChanged || permChanged) {
            entry.lastStatus = nextStatus;
            entry.lastPermissionCount = pendingPermissions;
            mutated = true;

            // User-driven direct sessions already surface Paseo's native approval prompt right in
            // the session tab; stay quiet in Personal Bot to avoid interrupting live back-and-forth.
            if (isExternal) {
              continue;
            }

            // Structured `ask_user_question` prompts naturally move the worker from running ->
            // needs_input (待处理) and render directly as Paseo's native interactive choice box
            // inside Vesper's chat view — never wake Vesper's LLM to paraphrase a questionnaire!
            if (allPendingAreQuestions) {
              if (entry.pendingNeedsInputWakeKey) {
                entry.pendingNeedsInputWakeKey = null;
                mutated = true;
              }
              continue;
            }

            if (settings.notifyOnWorkerEvent) {
              await this.notifications
                .send({
                  title: `Needs approval · ${entry.taskTitle}`,
                  body:
                    summary ??
                    `${entry.hostLabel} · ${entry.workspaceName} is waiting for permission`,
                  key: `pb-remote-${entry.agentId}-${nextStatus}-${now}`,
                  open: { type: "agent", agentId: entry.agentId },
                })
                .catch(() => undefined);
            }
          }

          if (isExternal || allPendingAreQuestions) {
            if (allPendingAreQuestions && entry.pendingNeedsInputWakeKey) {
              entry.pendingNeedsInputWakeKey = null;
              mutated = true;
            }
            continue;
          }

          const emitNeedsInputCard =
            (statusChanged || permChanged) && settings.autoReportWorkers
              ? async (resolvedBotId: string) => {
                  await this.appendCardFn(this.livePaseo!, resolvedBotId, {
                    taskTitle: entry.taskTitle,
                    hostId: entry.hostId,
                    hostLabel: entry.hostLabel,
                    workspaceId: entry.workspaceId,
                    workspaceName: entry.workspaceName,
                    agentId: entry.agentId,
                    status: nextStatus,
                    summary,
                    provider: entry.provider,
                  });
                }
              : undefined;

          if (settings.autoWakeCommander) {
            const wakeResult = await this.waker.wake(this.livePaseo, settings, {
              botAgentId: entry.botAgentId,
              workerAgentId: entry.agentId,
              hostId: entry.hostId,
              hostLabel: entry.hostLabel,
              workspaceId: entry.workspaceId,
              workspaceName: entry.workspaceName,
              taskTitle: entry.taskTitle,
              status: nextStatus,
              riskLevel: entry.riskLevel ?? "medium",
              source: entry.source ?? "dispatched",
              summary:
                wakeSummary ?? `Waiting for permission (${pendingPermissions} pending)`,
              provider: entry.provider,
              eventKey,
              beforeSend: emitNeedsInputCard,
            });
            const nextPendingKey = wakeResult === "failed" ? eventKey : null;
            if (entry.pendingNeedsInputWakeKey !== nextPendingKey) {
              entry.pendingNeedsInputWakeKey = nextPendingKey;
              mutated = true;
            }
          } else if (emitNeedsInputCard) {
            await this.waker.enqueueIdleAction(
              this.livePaseo,
              entry.botAgentId,
              emitNeedsInputCard,
              settings,
            );
          }
          continue;
        }

        // Terminal status: "completed" | "failed"
        // For unmanaged user-driven sessions (external / user-resumed), stay completely silent
        // on BOTH completions AND failures — never emit DispatchCards, OS notifications, or wake
        // Vesper for sessions that are not handed off to Vesper.
        if (isExternal) {
          if (nextStatus === "completed") {
            this.recordDirectActivity({
              hostId: entry.hostId,
              hostLabel: entry.hostLabel,
              workspaceId: entry.workspaceId,
              workspaceName: entry.workspaceName,
              agentId: entry.agentId,
              taskTitle: entry.taskTitle,
              provider: entry.provider || undefined,
              finishedAt: remoteUpdatedAt ?? new Date(now).toISOString(),
              summary,
            });
          }
          const latestEntry = this.tracked.get(key);
          if (latestEntry && latestEntry.roundId === entry.roundId) {
            this.tracked.delete(key);
            mutated = true;
          }
          continue;
        }

        const alreadyEmittedCard = entry.terminalCardSentForRound === entry.roundId;
        const statusChanged = nextStatus !== entry.lastStatus;
        if (!statusChanged && !alreadyEmittedCard) continue;

        if (!alreadyEmittedCard) {
          entry.lastStatus = nextStatus;
          entry.lastPermissionCount = pendingPermissions;
          entry.terminalCardSentForRound = entry.roundId;
          entry.pendingNeedsInputWakeKey = null;
          mutated = true;

          if (
            settings.notifyOnWorkerEvent &&
            shouldSendWorkerNotification(nextStatus, entry.riskLevel)
          ) {
            const title =
              nextStatus === "failed"
                ? `Worker failed · ${entry.taskTitle}`
                : `${settings.botName || "Vesper"} · ${entry.taskTitle}`;
            const body =
              summary ?? `Finished on ${entry.hostLabel} · ${entry.workspaceName}`;

            await this.notifications
              .send({
                title,
                body,
                key: `pb-remote-${entry.agentId}-${nextStatus}-${now}`,
                open: { type: "agent", agentId: entry.agentId },
              })
              .catch(() => undefined);
          }
        }

        const emitTerminalCard =
          !alreadyEmittedCard && settings.autoReportWorkers
            ? async (resolvedBotId: string) => {
                await this.appendCardFn(this.livePaseo!, resolvedBotId, {
                  taskTitle: entry.taskTitle,
                  hostId: entry.hostId,
                  hostLabel: entry.hostLabel,
                  workspaceId: entry.workspaceId,
                  workspaceName: entry.workspaceName,
                  agentId: entry.agentId,
                  status: nextStatus,
                  summary,
                  provider: entry.provider,
                });
              }
            : undefined;

        if (settings.autoWakeCommander) {
          const wakeResult = await this.waker.wake(this.livePaseo, settings, {
            botAgentId: entry.botAgentId,
            workerAgentId: entry.agentId,
            hostId: entry.hostId,
            hostLabel: entry.hostLabel,
            workspaceId: entry.workspaceId,
            workspaceName: entry.workspaceName,
            taskTitle: entry.taskTitle,
            status: nextStatus,
            riskLevel: entry.riskLevel ?? "medium",
            source: entry.source ?? "dispatched",
            summary: wakeSummary,
            fullOutputChars: wakeExcerpt.totalChars || undefined,
            outputTruncated: wakeExcerpt.truncated || undefined,
            provider: entry.provider,
            eventKey,
            beforeSend: emitTerminalCard,
          });
          if (wakeResult === "failed") {
            // Keep persisted entry so the next poll or post-restart reconnect retries auto-report.
            continue;
          }
          if (nextStatus === "completed" && !isExternal) {
            this.markWorkerReported(entry.hostId, entry.agentId, {
              reportedAt: this.nowFn(),
              workerUpdatedAt: remoteUpdatedAt,
            });
          }
        } else if (emitTerminalCard) {
          await this.waker.enqueueIdleAction(
            this.livePaseo,
            entry.botAgentId,
            emitTerminalCard,
            settings,
          );
          if (nextStatus === "completed" && !isExternal) {
            this.markWorkerReported(entry.hostId, entry.agentId, {
              reportedAt: this.nowFn(),
              workerUpdatedAt: remoteUpdatedAt,
            });
          }
        }

        // Clear the worker's unread/attention dot once Personal Bot has ingested a clean
        // Bot-dispatched completion so the user doesn't get duplicate red dots across workspaces.
        // Keep attention intact on failures, permission waits, or user-driven direct sessions.
        if (nextStatus === "completed" && !isExternal && this.clearAttentionFn) {
          void this.clearAttentionFn({
            hostId: entry.hostId,
            hostLabel: entry.hostLabel,
            agentId: entry.agentId,
          }).catch(() => false);
        }

        // Only remove after auto-report has been delivered (or disabled/deduped),
        // and only if a newer track() call did not supersede this round while awaiting wake.
        const latestEntry = this.tracked.get(key);
        if (latestEntry && latestEntry.roundId === entry.roundId) {
          this.tracked.delete(key);
          mutated = true;
        }
      }
    } catch {
      // Best-effort monitor
    } finally {
      this.polling = false;
      if (mutated) {
        await this.persist();
      }
      this.stopTimerIfEmpty();
      if (this.repollRequested && !this.disposed && this.tracked.size > 0) {
        this.repollRequested = false;
        void this.pollNow();
      } else {
        this.repollRequested = false;
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.ambientTimer) {
      clearInterval(this.ambientTimer);
      this.ambientTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.tracked.clear();
    this.recentDirectActivity.clear();
    this.inspectedAtByAgent.clear();
    this.activeLocalBotTurns.clear();
    this.handedOffSessions.clear();
    this.managedMeta.clear();
    this.releasedSessions.clear();
    this.mutatedManagedKeys.clear();
    this.livePaseo = null;
  }
}
