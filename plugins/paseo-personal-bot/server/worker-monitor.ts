import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { DispatchCardStatus, PersonalBotSettings } from "../shared/contracts";
import { appendDispatchCard, inspectWorkerAcrossHosts } from "./bot-manager";
import type { CommanderWaker } from "./commander-wake";
import type { MultiHostBridge } from "./host-bridge";

type PaseoApi = PluginHandlerContext["paseo"];

export interface TrackedRemoteWorker {
  hostId: string;
  hostLabel: string;
  workspaceId: string;
  workspaceName: string;
  agentId: string;
  botAgentId: string;
  taskTitle: string;
  provider: string;
  lastStatus: DispatchCardStatus;
  lastPermissionCount: number;
  startedAt: number;
}

/**
 * Watches workers dispatched to remote hosts (where this plugin is NOT installed)
 * and proactively reports completions, failures, and permission waits back into
 * Personal Bot's timeline + Paseo notifications.
 */
export class RemoteWorkerMonitor {
  private tracked = new Map<string, TrackedRemoteWorker>();
  private livePaseo: PaseoApi | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(
    private readonly readSettings: () => Promise<PersonalBotSettings>,
    private readonly bridge: MultiHostBridge,
    private readonly notifications: PluginServerContext["notifications"],
    private readonly waker: CommanderWaker,
  ) {}

  attachPaseo(paseo: PaseoApi): void {
    this.livePaseo = paseo;
  }

  track(worker: Omit<TrackedRemoteWorker, "lastStatus" | "lastPermissionCount" | "startedAt">): void {
    const key = `${worker.hostId}:${worker.agentId}`;
    this.tracked.set(key, {
      ...worker,
      lastStatus: "running",
      lastPermissionCount: 0,
      startedAt: Date.now(),
    });
    this.ensureTimer();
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
    if (this.polling || !this.livePaseo || this.tracked.size === 0) return;
    this.polling = true;
    try {
      const settings = await this.readSettings();
      const now = Date.now();

      for (const [key, entry] of [...this.tracked.entries()]) {
        // Expire stale trackers after 6 hours
        if (now - entry.startedAt > 6 * 3_600_000) {
          this.tracked.delete(key);
          continue;
        }

        const detail = await inspectWorkerAcrossHosts(this.livePaseo, this.bridge, {
          hostQuery: entry.hostId,
          agentId: entry.agentId,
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
          .find((m) => m.type === "assistant_message" && typeof m.text === "string" && m.text.trim())
          ?.text?.trim();
        const summary = latestAssistant ? latestAssistant.slice(0, 260) : undefined;
        const wakeSummary = latestAssistant ? latestAssistant.slice(0, 700) : undefined;

        const nextStatus: DispatchCardStatus =
          pendingPermissions > 0 || (requiresAttention && attentionReason === "permission")
            ? "needs_input"
            : rawStatus === "running" || rawStatus === "initializing"
              ? "running"
              : rawStatus === "error"
                ? "failed"
                : "completed";

        const statusChanged = nextStatus !== entry.lastStatus;
        const permChanged = nextStatus === "needs_input" && pendingPermissions !== entry.lastPermissionCount;

        if (!statusChanged && !permChanged) continue;

        entry.lastStatus = nextStatus;
        entry.lastPermissionCount = pendingPermissions;

        if (nextStatus === "completed" || nextStatus === "failed" || nextStatus === "needs_input") {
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
          }
        }
      }
    } catch {
      // Best-effort monitor
    } finally {
      this.polling = false;
      this.stopTimerIfEmpty();
    }
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.tracked.clear();
    this.livePaseo = null;
  }
}
