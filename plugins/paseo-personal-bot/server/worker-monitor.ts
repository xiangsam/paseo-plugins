import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type {
  DispatchCardStatus,
  PersonalBotSettings,
  TaskRiskLevel,
} from "../shared/contracts";
import { appendDispatchCard, inspectWorkerAcrossHosts } from "./bot-manager";
import type { CommanderWaker } from "./commander-wake";
import type { MultiHostBridge } from "./host-bridge";

type PaseoApi = PluginHandlerContext["paseo"];

const TRACKED_WORKERS_PATH = path.join(
  os.homedir(),
  ".paseo",
  "personal-bot",
  "tracked-workers.json",
);
const TRACK_EXPIRE_MS = 12 * 3_600_000;

export interface TrackedRemoteWorker {
  hostId: string;
  hostLabel: string;
  workspaceId: string;
  workspaceName: string;
  agentId: string;
  botAgentId: string;
  taskTitle: string;
  riskLevel?: TaskRiskLevel;
  provider: string;
  lastStatus: DispatchCardStatus;
  lastPermissionCount: number;
  startedAt: number;
}

/**
 * Watches workers dispatched to remote hosts (where this plugin is NOT installed)
 * and proactively reports completions, failures, and permission waits back into
 * Personal Bot's timeline + Paseo notifications + CommanderWaker.
 *
 * Persists tracked workers to ~/.paseo/personal-bot/tracked-workers.json so
 * plugin reloads or daemon restarts never drop active remote workers.
 */
export class RemoteWorkerMonitor {
  private tracked = new Map<string, TrackedRemoteWorker>();
  private livePaseo: PaseoApi | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private loadedFromDisk = false;

  constructor(
    private readonly readSettings: () => Promise<PersonalBotSettings>,
    private readonly bridge: MultiHostBridge,
    private readonly notifications: PluginServerContext["notifications"],
    private readonly waker: CommanderWaker,
  ) {}

  private async ensureLoaded(): Promise<void> {
    if (this.loadedFromDisk) return;
    this.loadedFromDisk = true;
    try {
      const raw = await fs.readFile(TRACKED_WORKERS_PATH, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const entry = item as Partial<TrackedRemoteWorker>;
        if (!entry.hostId || !entry.agentId || !entry.botAgentId) continue;
        if (entry.startedAt && now - entry.startedAt > TRACK_EXPIRE_MS) continue;
        const key = `${entry.hostId}:${entry.agentId}`;
        if (!this.tracked.has(key)) {
          this.tracked.set(key, {
            hostId: entry.hostId,
            hostLabel: entry.hostLabel || entry.hostId,
            workspaceId: entry.workspaceId || "",
            workspaceName: entry.workspaceName || entry.workspaceId || "workspace",
            agentId: entry.agentId,
            botAgentId: entry.botAgentId,
            taskTitle: entry.taskTitle || `Task ${entry.agentId.slice(0, 7)}`,
            riskLevel: entry.riskLevel ?? "medium",
            provider: entry.provider || "",
            lastStatus: entry.lastStatus || "running",
            lastPermissionCount: entry.lastPermissionCount ?? 0,
            startedAt: entry.startedAt || now,
          });
        }
      }
      this.ensureTimer();
    } catch {
      // No persisted tracked workers yet
    }
  }

  private async persist(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(TRACKED_WORKERS_PATH), { recursive: true });
      const data = JSON.stringify([...this.tracked.values()], null, 2);
      const tmp = `${TRACKED_WORKERS_PATH}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmp, data, "utf8");
      await fs.rename(tmp, TRACKED_WORKERS_PATH);
    } catch {
      // Best-effort persistence
    }
  }

  attachPaseo(paseo: PaseoApi): void {
    this.livePaseo = paseo;
    void this.ensureLoaded().then(() => {
      if (this.tracked.size > 0) {
        this.ensureTimer();
      }
    });
  }

  /**
   * Called whenever a client host-bridge subscribes/reconnects so any remote worker
   * that completed while the bridge or plugin was restarting gets reconciled right away.
   */
  onBridgeConnected(paseo: PaseoApi): void {
    this.attachPaseo(paseo);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureLoaded().then(() => {
        if (this.tracked.size > 0) {
          this.ensureTimer();
          void this.poll();
        }
      });
    }, 650);
  }

  track(
    worker: Omit<TrackedRemoteWorker, "lastStatus" | "lastPermissionCount" | "startedAt">,
  ): void {
    const key = `${worker.hostId}:${worker.agentId}`;
    this.tracked.set(key, {
      ...worker,
      lastStatus: "running",
      lastPermissionCount: 0,
      startedAt: Date.now(),
    });
    this.ensureTimer();
    void this.persist();
  }

  private ensureTimer(): void {
    if (this.timer || this.tracked.size === 0) return;
    this.timer = setInterval(() => {
      void this.poll();
    }, 5_000);
  }

  private stopTimerIfEmpty(): void {
    if (this.tracked.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async poll(): Promise<void> {
    await this.ensureLoaded();
    if (this.polling || !this.livePaseo || this.tracked.size === 0) return;
    this.polling = true;
    let mutated = false;
    try {
      const settings = await this.readSettings();
      const now = Date.now();

      for (const [key, entry] of [...this.tracked.entries()]) {
        if (now - entry.startedAt > TRACK_EXPIRE_MS) {
          this.tracked.delete(key);
          mutated = true;
          continue;
        }

        const detail = await inspectWorkerAcrossHosts(this.livePaseo, this.bridge, {
          hostQuery: entry.hostId,
          agentId: entry.agentId,
          maxChars: 1_200,
          messageLimit: 4,
        }).catch(() => null);

        if (!detail) continue;

        const record = detail as Record<string, unknown>;
        const rawStatus = String(record.status ?? "idle");
        const requiresAttention = Boolean(record.requiresAttention);
        const attentionReason = String(record.attentionReason ?? "");
        const pendingPermissions = Number(record.pendingPermissions ?? 0);
        const recentMessages = Array.isArray(record.recentMessages)
          ? (record.recentMessages as Array<{ type?: string; text?: string }>)
          : [];

        const latestAssistant = [...recentMessages]
          .reverse()
          .find(
            (m) =>
              m.type === "assistant_message" && typeof m.text === "string" && m.text.trim(),
          )
          ?.text?.trim();
        const summary = latestAssistant ? latestAssistant.slice(0, 260) : undefined;
        const wakeSummary = latestAssistant ? latestAssistant.slice(0, 700) : undefined;

        const nextStatus: DispatchCardStatus =
          pendingPermissions > 0 ||
          (requiresAttention && attentionReason === "permission")
            ? "needs_input"
            : rawStatus === "running" || rawStatus === "initializing"
              ? "running"
              : rawStatus === "error"
                ? "failed"
                : "completed";

        const statusChanged = nextStatus !== entry.lastStatus;
        const permChanged =
          nextStatus === "needs_input" &&
          pendingPermissions !== entry.lastPermissionCount;

        if (!statusChanged && !permChanged) continue;

        entry.lastStatus = nextStatus;
        entry.lastPermissionCount = pendingPermissions;
        mutated = true;

        if (
          nextStatus === "completed" ||
          nextStatus === "failed" ||
          nextStatus === "needs_input"
        ) {
          if (settings.autoReportWorkers) {
            await appendDispatchCard(this.livePaseo, entry.botAgentId, {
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

          if (settings.notifyOnWorkerEvent) {
            const title =
              nextStatus === "needs_input"
                ? `Needs approval · ${entry.taskTitle}`
                : nextStatus === "failed"
                  ? `Worker failed · ${entry.taskTitle}`
                  : `${settings.botName || "Personal Bot"} · ${entry.taskTitle}`;
            const body =
              summary ??
              (nextStatus === "needs_input"
                ? `${entry.hostLabel} · ${entry.workspaceName} is waiting for permission`
                : `Finished on ${entry.hostLabel} · ${entry.workspaceName}`);

            await this.notifications
              .send({
                title,
                body,
                key: `pb-remote-${entry.agentId}-${nextStatus}-${Date.now()}`,
                open: { type: "agent", agentId: entry.agentId },
              })
              .catch(() => undefined);
          }

          if (settings.autoWakeCommander) {
            void this.waker.wake(this.livePaseo, settings, {
              botAgentId: entry.botAgentId,
              workerAgentId: entry.agentId,
              hostId: entry.hostId,
              hostLabel: entry.hostLabel,
              workspaceId: entry.workspaceId,
              workspaceName: entry.workspaceName,
              taskTitle: entry.taskTitle,
              status: nextStatus,
              riskLevel: entry.riskLevel ?? "medium",
              summary:
                wakeSummary ??
                (nextStatus === "needs_input"
                  ? `Waiting for permission (${pendingPermissions} pending)`
                  : undefined),
              provider: entry.provider,
            });
          }

          if (nextStatus === "completed" || nextStatus === "failed") {
            this.tracked.delete(key);
            mutated = true;
          }
        }
      }
    } catch {
      // Best-effort monitor
    } finally {
      this.polling = false;
      if (mutated) {
        void this.persist();
      }
      this.stopTimerIfEmpty();
    }
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.tracked.clear();
    this.livePaseo = null;
  }
}
