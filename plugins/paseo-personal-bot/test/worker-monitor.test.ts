import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  BOT_DISPATCHED_BY_LABEL,
  BOT_RISK_LEVEL_LABEL,
  BOT_TASK_TITLE_LABEL,
  DEFAULT_PERSONAL_BOT_SETTINGS,
  isDelegatedSubagent,
  PASEO_PARENT_AGENT_LABEL,
  type DispatchCardData,
  type PersonalBotSettings,
} from "../shared/contracts";
import { inspectWorkerAcrossHosts, mergeTrackedWorkersIntoHub, messageWorkerAcrossHosts } from "../server/bot-manager";
import { CommanderWaker, shouldSendWorkerNotification } from "../server/commander-wake";
import { MultiHostBridge } from "../server/host-bridge";
import { RemoteWorkerMonitor } from "../server/worker-monitor";

type PaseoApi = PluginHandlerContext["paseo"];
type NotificationsApi = PluginServerContext["notifications"];

interface MockRemoteWorkerState {
  agentId: string;
  workspaceId: string;
  cwd: string;
  provider: string;
  model?: string | null;
  title: string;
  labels: Record<string, string>;
  archivedAt?: string | null;
  status: string;
  requiresAttention: boolean;
  attentionReason: string | null;
  pendingPermissions: number;
  hasQuestionPermission?: boolean;
  allPendingAreQuestions?: boolean;
  updatedAt: string;
  recentMessages: Array<{ type: string; text: string }>;
}

async function makeTempStoragePath(prefix: string): Promise<{ dir: string; file: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `pb-monitor-${prefix}-`));
  return { dir, file: path.join(dir, "tracked-workers.json") };
}

function makeMockPaseo(options?: {
  selfId?: string;
  selfLabel?: string;
  archivedBotIds?: Set<string>;
  failSendRemaining?: { count: number };
  sentPrompts?: Array<{ agentId: string; prompt: string }>;
}): PaseoApi {
  const selfId = options?.selfId ?? "srv_local";
  const selfLabel = options?.selfLabel ?? "SAMTIHUANG-MC1";
  const archivedBotIds = options?.archivedBotIds ?? new Set<string>();
  const sentPrompts = options?.sentPrompts ?? [];
  const failSendRemaining = options?.failSendRemaining ?? { count: 0 };

  return {
    hosts: {
      list: async () => ({
        self: { serverId: selfId, label: selfLabel },
        hosts: [],
      }),
      client: async () => {
        throw new Error("daemon peer not mocked");
      },
    },
    agents: {
      ref: (agentId: string) => ({
        refresh: async () => ({
          agent: {
            id: agentId,
            archivedAt: archivedBotIds.has(agentId) ? "2026-12-07T12:00:00Z" : null,
          },
        }),
        send: async (prompt: string) => {
          if (failSendRemaining.count > 0) {
            failSendRemaining.count--;
            throw new Error("daemon restarting");
          }
          sentPrompts.push({ agentId, prompt });
        },
        timeline: {
          append: async () => undefined,
        },
      }),
    },
  } as unknown as PaseoApi;
}

function makeMockNotifications(recorded: Array<{ title: string; body: string }>): NotificationsApi {
  return {
    send: async (payload: { title: string; body: string }) => {
      recorded.push({ title: payload.title, body: payload.body });
    },
  } as unknown as NotificationsApi;
}

function attachBridgeHandler(
  bridge: MultiHostBridge,
  handler: (cmd: { serverId: string; action: string; payload: Record<string, unknown> }) => unknown,
): AbortController {
  const ac = new AbortController();
  void bridge.addSubscriber(async (cmd) => {
    try {
      const data = handler(cmd);
      bridge.resolveReply({ requestId: cmd.requestId, ok: true, data });
    } catch (err) {
      bridge.resolveReply({
        requestId: cmd.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, ac.signal);
  return ac;
}

describe("RemoteWorkerMonitor & CommanderWaker", () => {
  it("reports multi-round personal_bot_message_worker continuations and guards stale pre-prompt idle snapshots", async () => {
    const { dir, file } = await makeTempStoragePath("multi-round");
    let nowMs = Date.parse("2026-12-07T12:15:00Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const cards: DispatchCardData[] = [];
    const notices: Array<{ title: string; body: string }> = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const remoteState: MockRemoteWorkerState = {
      agentId: "925e0de3-059d-4f38-9d40-86854ac79130",
      workspaceId: "wks_5568d949cd",
      cwd: "/data/trpc_rapid_ocr",
      provider: "claude",
      model: "sonnet-4",
      title: "trpc_rapid_ocr 接入 validation 插件",
      labels: {
        [BOT_TASK_TITLE_LABEL]: "trpc_rapid_ocr 接入 validation 插件",
        [BOT_RISK_LEVEL_LABEL]: "medium",
      },
      archivedAt: null,
      status: "running",
      requiresAttention: false,
      attentionReason: null,
      pendingPermissions: 0,
      updatedAt: "2026-12-07T12:15:30Z",
      recentMessages: [{ type: "user_message", text: "Round 1 prompt" }],
    };

    const sentToRemote: string[] = [];
    const bridgeAc = attachBridgeHandler(bridge, (cmd) => {
      if (cmd.action === "inspect-worker") {
        return { ...remoteState, recentMessages: [...remoteState.recentMessages] };
      }
      if (cmd.action === "message-worker") {
        sentToRemote.push(String(cmd.payload.prompt ?? ""));
        return { sent: true };
      }
      throw new Error(`Unexpected action ${cmd.action}`);
    });

    const waker = new CommanderWaker({ now: () => nowMs });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications(notices),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        startupGraceMs: 45_000,
        now: () => nowMs,
        appendCard: async (_p, _b, card) => {
          cards.push(card);
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);

      // Round 1: initial dispatch
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: remoteState.workspaceId,
        workspaceName: "trpc_rapid_ocr",
        agentId: remoteState.agentId,
        botAgentId: "bot-main",
        taskTitle: remoteState.title,
        riskLevel: "medium",
        provider: "claude/sonnet-4",
      });

      await monitor.pollNow();
      assert.equal(sentPrompts.length, 0);

      // Round 1 finishes
      nowMs = Date.parse("2026-12-07T12:16:18Z");
      remoteState.status = "idle";
      remoteState.requiresAttention = true;
      remoteState.attentionReason = "finished";
      remoteState.updatedAt = "2026-12-07T12:16:18Z";
      remoteState.recentMessages.push({
        type: "assistant_message",
        text: "Done.",
      });

      await monitor.pollNow();
      assert.equal(sentPrompts.length, 1);
      assert.match(sentPrompts[0]!.prompt, /\[Worker Event · Auto-Report\] \[COMPLETED\]/);
      assert.equal(monitor.listTracked().length, 0);

      // Round 2: continue via messageWorkerAcrossHosts (re-activates tracking with pre-send baseline)
      nowMs = Date.parse("2026-12-07T12:23:02Z");
      const msgRes = await messageWorkerAcrossHosts(paseo, bridge, {
        hostQuery: remoteHostId,
        agentId: remoteState.agentId,
        prompt: "Round 2 follow-up: run test deploy",
        botAgentId: "bot-main",
        onRemoteMessaged: (w) => monitor.track(w),
      });
      assert.equal(msgRes.ok, true);
      assert.equal(sentToRemote.length, 1);
      assert.equal(monitor.listTracked().length, 1);
      assert.equal(monitor.listTracked()[0]!.baselineUpdatedAt, "2026-12-07T12:16:18Z");

      // Poll immediately BEFORE remote host flips from idle -> running (stale snapshot)
      nowMs += 1_000;
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 1, "must NOT prematurely report stale pre-prompt idle state");
      assert.equal(monitor.listTracked().length, 1, "must stay tracked while stale idle");

      // Poll right after remote host writes user_message but before provider switches to running
      nowMs += 2_000;
      remoteState.updatedAt = "2026-12-07T12:23:05Z";
      remoteState.recentMessages.push({
        type: "user_message",
        text: "Round 2 follow-up: run test deploy",
      });
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 1, "must NOT prematurely report while tail is user_message");
      assert.equal(monitor.listTracked().length, 1);

      // Remote host enters running
      nowMs += 3_000;
      remoteState.status = "running";
      remoteState.requiresAttention = false;
      remoteState.attentionReason = null;
      await monitor.pollNow();
      assert.equal(monitor.listTracked()[0]!.observedRunning, true);

      // Round 2 finishes
      nowMs = Date.parse("2026-12-07T12:41:04Z");
      remoteState.status = "idle";
      remoteState.requiresAttention = true;
      remoteState.attentionReason = "finished";
      remoteState.updatedAt = "2026-12-07T12:41:04Z";
      remoteState.recentMessages.push({
        type: "assistant_message",
        text: "Round 2 deployed to test env successfully.",
      });
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 2, "Round 2 completion must trigger auto-report");
      assert.match(sentPrompts[1]!.prompt, /Round 2 deployed to test env successfully/);
      assert.equal(monitor.listTracked().length, 0);

      // Round 3: fast follow-up within 45s cooldown returning IDENTICAL short text ("Done.")
      nowMs += 5_000;
      const msgRes3 = await messageWorkerAcrossHosts(paseo, bridge, {
        hostQuery: remoteHostId,
        agentId: remoteState.agentId,
        prompt: "Round 3 quick check",
        botAgentId: "bot-main",
        onRemoteMessaged: (w) => monitor.track(w),
      });
      assert.equal(msgRes3.ok, true);

      // Suppose Round 3 completes in 2 seconds BEFORE any poll sees status="running"
      nowMs += 2_000;
      remoteState.status = "idle";
      remoteState.requiresAttention = true;
      remoteState.attentionReason = "finished";
      remoteState.updatedAt = "2026-12-07T12:41:11Z";
      remoteState.recentMessages.push(
        { type: "user_message", text: "Round 3 quick check" },
        { type: "assistant_message", text: "Done." },
      );

      await monitor.pollNow();
      assert.equal(
        sentPrompts.length,
        3,
        "Fast Round 3 completion within 45s cooldown must NOT be falsely deduped or missed",
      );
      assert.equal(cards.length, 3);
      assert.equal(
        notices.length,
        0,
        "Routine medium-risk completions should not pop OS notifications",
      );
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("persists tracked workers across restart, backfills completed workers, and does not clobber disk on early track()", async () => {
    const { dir, file } = await makeTempStoragePath("restart");
    let nowMs = Date.parse("2026-12-07T13:10:00Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const cards: DispatchCardData[] = [];
    const notices: Array<{ title: string; body: string }> = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts });
    const remoteHostId = "srv_U6vcWvLIk8pd";

    const workers = new Map<string, MockRemoteWorkerState>([
      [
        "2808aba2-3388-469d-9849-cd97b9d1bf5a",
        {
          agentId: "2808aba2-3388-469d-9849-cd97b9d1bf5a",
          workspaceId: "wks_48eb1a0c3b517eb4",
          cwd: "/data/anime_director",
          provider: "claude",
          model: "sonnet-4",
          title: "运行维护上线实测",
          labels: { [BOT_TASK_TITLE_LABEL]: "运行维护上线实测" },
          archivedAt: null,
          status: "running",
          requiresAttention: false,
          attentionReason: null,
          pendingPermissions: 0,
          updatedAt: "2026-12-07T13:10:00Z",
          recentMessages: [{ type: "user_message", text: "Deploy check" }],
        },
      ],
      [
        "new-worker-after-restart",
        {
          agentId: "new-worker-after-restart",
          workspaceId: "wks_new",
          cwd: "/data/new",
          provider: "claude",
          model: "sonnet-4",
          title: "New Task",
          labels: {},
          archivedAt: null,
          status: "running",
          requiresAttention: false,
          attentionReason: null,
          pendingPermissions: 0,
          updatedAt: "2026-12-07T13:20:00Z",
          recentMessages: [{ type: "user_message", text: "Start new task" }],
        },
      ],
    ]);

    // Instance 1 tracks worker before restart
    const bridge1 = new MultiHostBridge();
    const waker1 = new CommanderWaker({ now: () => nowMs });
    const monitor1 = new RemoteWorkerMonitor(
      async () => settings,
      bridge1,
      makeMockNotifications(notices),
      waker1,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        now: () => nowMs,
        appendCard: async (_p, _b, c) => {
          cards.push(c);
        },
      },
    );

    monitor1.track({
      hostId: remoteHostId,
      hostLabel: "VM-8-247-tencentos",
      workspaceId: "wks_48eb1a0c3b517eb4",
      workspaceName: "运行维护",
      agentId: "2808aba2-3388-469d-9849-cd97b9d1bf5a",
      botAgentId: "bot-main",
      taskTitle: "运行维护上线实测",
      provider: "claude/sonnet-4",
      observedRunning: true,
    });
    await monitor1.flush();
    monitor1.dispose();
    waker1.dispose();
    bridge1.dispose();

    // While plugin/daemon is restarting, worker 2808aba2 finishes on remote host
    nowMs = Date.parse("2026-12-07T13:19:53Z");
    const finishedWorker = workers.get("2808aba2-3388-469d-9849-cd97b9d1bf5a")!;
    finishedWorker.status = "idle";
    finishedWorker.requiresAttention = true;
    finishedWorker.attentionReason = "finished";
    finishedWorker.updatedAt = "2026-12-07T13:19:53Z";
    finishedWorker.recentMessages.push({
      type: "assistant_message",
      text: "运行维护上线实测已完成并验证通过。",
    });

    // Instance 2 starts fresh: note appHosts is EMPTY (simulating reload before registerAppHostsRpc!),
    // only hostBridgeSub is connected!
    const bridge2 = new MultiHostBridge();
    const bridgeAc2 = attachBridgeHandler(bridge2, (cmd) => {
      if (cmd.action === "inspect-worker") {
        const w = workers.get(String(cmd.payload.agentId));
        return w ? { ...w, recentMessages: [...w.recentMessages] } : null;
      }
      throw new Error(`Unexpected action ${cmd.action}`);
    });
    const waker2 = new CommanderWaker({ now: () => nowMs });
    const monitor2 = new RemoteWorkerMonitor(
      async () => settings,
      bridge2,
      makeMockNotifications(notices),
      waker2,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        reconnectDelayMs: 10,
        now: () => nowMs,
        appendCard: async (_p, _b, c) => {
          cards.push(c);
        },
      },
    );

    try {
      // Simulate calling track(newWorker) BEFORE ensureLoaded() finishes -> must NOT clobber 2808aba2 on disk!
      monitor2.attachPaseo(paseo);
      monitor2.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_new",
        workspaceName: "new",
        agentId: "new-worker-after-restart",
        botAgentId: "bot-main",
        taskTitle: "New Task",
        provider: "claude/sonnet-4",
      });
      await monitor2.flush();

      assert.equal(
        monitor2.listTracked().length,
        2,
        "early track() after restart must merge with persisted workers instead of clobbering disk",
      );

      // Poll directly even though bridge2.appHosts is still empty (direct app-bridge fallback)
      await monitor2.pollNow();
      assert.equal(sentPrompts.length, 1, "completed worker from before restart must be backfilled");
      assert.match(sentPrompts[0]!.prompt, /运行维护上线实测已完成并验证通过/);
      assert.equal(monitor2.listTracked().length, 1);
      assert.equal(monitor2.listTracked()[0]!.agentId, "new-worker-after-restart");
    } finally {
      bridgeAc2.abort();
      monitor2.dispose();
      waker2.dispose();
      bridge2.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("retries auto-report if commander wake fails during restart without duplicating cards or notifications", async () => {
    const { dir, file } = await makeTempStoragePath("wake-retry");
    let nowMs = Date.parse("2026-12-07T13:19:50Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const cards: DispatchCardData[] = [];
    const notices: Array<{ title: string; body: string }> = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const failSendRemaining = { count: 1 };
    const paseo = makeMockPaseo({ sentPrompts, failSendRemaining });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const remoteState: MockRemoteWorkerState = {
      agentId: "retry-worker-1",
      workspaceId: "wks_retry",
      cwd: "/data/retry",
      provider: "claude",
      model: "sonnet-4",
      title: "Retry Test Task",
      labels: {},
      archivedAt: null,
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      pendingPermissions: 0,
      updatedAt: "2026-12-07T13:19:53Z",
      recentMessages: [
        { type: "user_message", text: "Run task" },
        { type: "assistant_message", text: "Finished during restart window." },
      ],
    };

    const bridgeAc = attachBridgeHandler(bridge, () => ({
      ...remoteState,
      recentMessages: [...remoteState.recentMessages],
    }));
    const waker = new CommanderWaker({ now: () => nowMs });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications(notices),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        now: () => nowMs,
        appendCard: async (_p, _b, c) => {
          cards.push(c);
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_retry",
        workspaceName: "retry",
        agentId: "retry-worker-1",
        botAgentId: "bot-main",
        taskTitle: "Retry Test Task",
        riskLevel: "high",
        provider: "claude/sonnet-4",
        observedRunning: true,
      });

      // Poll 1: commander send throws (mid-restart) -> must NOT drop tracked entry!
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 0);
      assert.equal(cards.length, 1);
      assert.equal(notices.length, 1);
      assert.equal(
        monitor.listTracked().length,
        1,
        "failed wake must retain tracked entry for retry",
      );

      // Poll 2 (5s later): commander is back -> retry succeeds without duplicate card/notification
      nowMs += 5_000;
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 1, "retry must succeed after dedupe lock released on failure");
      assert.match(sentPrompts[0]!.prompt, /Finished during restart window/);
      assert.equal(cards.length, 1, "must NOT append duplicate dispatch card on wake retry");
      assert.equal(notices.length, 1, "must NOT send duplicate notification on wake retry");
      assert.equal(monitor.listTracked().length, 0, "must clean up after wake succeeds");
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("adopts running remote workers during reconciliation, ignores historical idle ones, and cleans up archived workers", async () => {
    const { dir, file } = await makeTempStoragePath("adopt");
    let nowMs = Date.parse("2026-12-07T13:00:00Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const notices: Array<{ title: string; body: string }> = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const states = new Map<string, MockRemoteWorkerState>([
      [
        "adopted-running",
        {
          agentId: "adopted-running",
          workspaceId: "wks_1",
          cwd: "/data/proj",
          provider: "claude",
          model: "sonnet-4",
          title: "Adopted Running Task",
          labels: {},
          archivedAt: null,
          status: "running",
          requiresAttention: false,
          attentionReason: null,
          pendingPermissions: 0,
          updatedAt: "2026-12-07T13:00:00Z",
          recentMessages: [],
        },
      ],
      [
        "archived-worker",
        {
          agentId: "archived-worker",
          workspaceId: "wks_2",
          cwd: "/data/old",
          provider: "claude",
          model: "sonnet-4",
          title: "Archived Task",
          labels: {},
          archivedAt: "2026-12-07T13:01:00Z",
          status: "idle",
          requiresAttention: false,
          attentionReason: null,
          pendingPermissions: 0,
          updatedAt: "2026-12-07T13:01:00Z",
          recentMessages: [],
        },
      ],
    ]);

    const bridgeAc = attachBridgeHandler(bridge, (cmd) => {
      const s = states.get(String(cmd.payload.agentId));
      return s ? { ...s, recentMessages: [...s.recentMessages] } : null;
    });
    const waker = new CommanderWaker({ now: () => nowMs });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications(notices),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        now: () => nowMs,
        appendCard: async () => undefined,
        reconcileRunning: async () => [
          {
            hostId: remoteHostId,
            hostLabel: "VM-8-247-tencentos",
            workspaceId: "wks_1",
            workspaceName: "proj",
            agentId: "adopted-running",
            botAgentId: "bot-main",
            taskTitle: "Adopted Running Task",
            provider: "claude/sonnet-4",
            status: "running",
          },
          {
            hostId: remoteHostId,
            hostLabel: "VM-8-247-tencentos",
            workspaceId: "wks_old",
            workspaceName: "old",
            agentId: "already-idle-old",
            botAgentId: "bot-main",
            taskTitle: "Old Completed Task",
            provider: "claude/sonnet-4",
            status: "idle",
          },
        ],
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_2",
        workspaceName: "old",
        agentId: "archived-worker",
        botAgentId: "bot-main",
        taskTitle: "Archived Task",
        provider: "claude/sonnet-4",
        observedRunning: true,
      });

      await monitor.reconcileAndPoll();

      // archived-worker silently dropped without report; already-idle-old ignored; adopted-running tracked
      assert.equal(sentPrompts.length, 0);
      assert.deepEqual(
        monitor.listTracked().map((w) => w.agentId),
        ["adopted-running"],
      );

      // Now adopted-running finishes -> must report!
      nowMs += 30_000;
      const adopted = states.get("adopted-running")!;
      adopted.status = "idle";
      adopted.requiresAttention = true;
      adopted.attentionReason = "finished";
      adopted.updatedAt = "2026-12-07T13:00:30Z";
      adopted.recentMessages.push({
        type: "assistant_message",
        text: "Adopted worker finished cleanly.",
      });

      await monitor.pollNow();
      assert.equal(sentPrompts.length, 1);
      assert.match(sentPrompts[0]!.prompt, /Adopted worker finished cleanly/);
      assert.equal(monitor.listTracked().length, 0);
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("handles needs_input -> running -> completed lifecycle and CommanderWaker dedupe + archived bot fallback", async () => {
    const { dir, file } = await makeTempStoragePath("perm-dedupe");
    let nowMs = Date.parse("2026-12-07T13:00:00Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const notices: Array<{ title: string; body: string }> = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const archivedBotIds = new Set<string>(["bot-archived"]);
    const paseo = makeMockPaseo({ sentPrompts, archivedBotIds });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const remoteState: MockRemoteWorkerState = {
      agentId: "perm-worker",
      workspaceId: "wks_perm",
      cwd: "/data/perm",
      provider: "claude",
      model: "sonnet-4",
      title: "Perm Task",
      labels: {},
      archivedAt: null,
      status: "idle",
      requiresAttention: true,
      attentionReason: "permission",
      pendingPermissions: 1,
      updatedAt: "2026-12-07T13:00:10Z",
      recentMessages: [],
    };

    const bridgeAc = attachBridgeHandler(bridge, () => ({
      ...remoteState,
      recentMessages: [...remoteState.recentMessages],
    }));

    const waker = new CommanderWaker({
      now: () => nowMs,
      ensureCommander: async () => ({
        workspaceId: "wks_bot",
        agentId: "bot-active-fallback",
        created: false,
      }),
    });

    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications(notices),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        now: () => nowMs,
        appendCard: async () => undefined,
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_perm",
        workspaceName: "perm",
        agentId: "perm-worker",
        botAgentId: "bot-archived",
        taskTitle: "Perm Task",
        provider: "claude/sonnet-4",
      });

      // Transition to needs_input -> wakes active fallback bot, stays tracked
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 1);
      assert.equal(sentPrompts[0]!.agentId, "bot-active-fallback");
      assert.match(sentPrompts[0]!.prompt, /\[NEEDS APPROVAL\]/);
      assert.equal(monitor.listTracked().length, 1);

      // Duplicate poll in same needs_input state -> no duplicate wake
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 1);

      // Approved -> running -> completed
      remoteState.status = "running";
      remoteState.requiresAttention = false;
      remoteState.attentionReason = null;
      remoteState.pendingPermissions = 0;
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 1);

      nowMs += 10_000;
      remoteState.status = "idle";
      remoteState.requiresAttention = true;
      remoteState.attentionReason = "finished";
      remoteState.updatedAt = "2026-12-07T13:00:20Z";
      remoteState.recentMessages.push({ type: "assistant_message", text: "Approved and done." });
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 2);
      assert.match(sentPrompts[1]!.prompt, /\[COMPLETED\]/);
      assert.equal(monitor.listTracked().length, 0);

      // Direct CommanderWaker dedupe boundary check
      const r1 = await waker.wake(paseo, settings, {
        botAgentId: "bot-active-fallback",
        workerAgentId: "w-x",
        hostId: remoteHostId,
        workspaceId: "wks_x",
        workspaceName: "x",
        taskTitle: "Task X",
        status: "completed",
        summary: "OK",
        eventKey: "round-1",
      });
      const r2 = await waker.wake(paseo, settings, {
        botAgentId: "bot-active-fallback",
        workerAgentId: "w-x",
        hostId: remoteHostId,
        workspaceId: "wks_x",
        workspaceName: "x",
        taskTitle: "Task X",
        status: "completed",
        summary: "OK",
        eventKey: "round-1",
      });
      const r3 = await waker.wake(paseo, settings, {
        botAgentId: "bot-active-fallback",
        workerAgentId: "w-x",
        hostId: remoteHostId,
        workspaceId: "wks_x",
        workspaceName: "x",
        taskTitle: "Task X",
        status: "completed",
        summary: "OK",
        eventKey: "round-2",
      });
      assert.equal(r1, "sent");
      assert.equal(r2, "deduped");
      assert.equal(r3, "sent");

      // Also confirm inspectWorkerAcrossHosts direct app-bridge fallback works when appHosts is empty
      const emptyBridge = new MultiHostBridge();
      const emptyAc = attachBridgeHandler(emptyBridge, () => ({ ...remoteState }));
      try {
        const direct = await inspectWorkerAcrossHosts(paseo, emptyBridge, {
          hostQuery: remoteHostId,
          agentId: "perm-worker",
        });
        assert.ok(direct);
        assert.equal(direct.hostId, remoteHostId);
      } finally {
        emptyAc.abort();
        emptyBridge.dispose();
      }
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("mergeTrackedWorkersIntoHub includes Bot-messaged pre-existing workers (without BOT_DISPATCHED_BY_LABEL) and cleans /model titles", () => {
    const nowMs = Date.parse("2026-12-08T07:30:00Z");
    const hub = {
      dispatchedWorkers: [
        {
          hostId: "srv_remote",
          hostLabel: "VM-8-247-tencentos",
          agentId: "086ed488-d2ca-4040-83a9-79fc1a58d5b3",
          workspaceId: "wks_ops",
          workspaceName: "运行维护",
          taskTitle: "本地流程全阶段模型选型对比",
          provider: "pi/gemini-4-neon",
          status: "running" as const,
          updatedAt: "2026-12-08T07:28:00Z",
        },
      ],
      workspaces: [
        {
          hostId: "srv_remote",
          hostLabel: "VM-8-247-tencentos",
          id: "wks_sft",
          projectId: "proj_sft",
          projectName: "event_relation",
          title: "sft",
          directory: "/cfs/event_relation",
          status: "active",
          agentCount: 1,
          runningCount: 1,
          attentionCount: 0,
          primaryAgentId: "c1e526d4-62ca-43f4-8982-f56ca46a81b2",
          lastActivityAt: "2026-12-08T07:29:40Z",
          isStale: false,
          agents: [
            {
              agentId: "c1e526d4-62ca-43f4-8982-f56ca46a81b2",
              title: "/model",
              provider: "claude/gemini-4-neon",
              status: "running" as const,
              updatedAt: "2026-12-08T07:29:40Z",
              isDispatched: false,
              isStale: false,
            },
          ],
        },
      ],
    };

    const merged = mergeTrackedWorkersIntoHub(
      hub,
      [
        {
          hostId: "srv_remote",
          hostLabel: "VM-8-247-tencentos",
          workspaceId: "wks_sft",
          workspaceName: "sft",
          agentId: "c1e526d4-62ca-43f4-8982-f56ca46a81b2",
          taskTitle: "/model",
          provider: "claude/gemini-4-neon",
          lastStatus: "running",
          startedAt: nowMs - 30_000,
          observedRunning: true,
        },
        {
          // Duplicate of already-dispatched worker should not create duplicate rows
          hostId: "srv_remote",
          hostLabel: "VM-8-247-tencentos",
          workspaceId: "wks_ops",
          workspaceName: "运行维护",
          agentId: "086ed488-d2ca-4040-83a9-79fc1a58d5b3",
          taskTitle: "本地流程全阶段模型选型对比",
          provider: "pi/gemini-4-neon",
          lastStatus: "running",
          startedAt: nowMs - 60_000,
          observedRunning: true,
        },
      ],
      nowMs,
    );

    assert.equal(merged.dispatchedWorkers.length, 2);
    const sft = merged.dispatchedWorkers.find(
      (w) => w.agentId === "c1e526d4-62ca-43f4-8982-f56ca46a81b2",
    );
    assert.ok(sft, "Pre-existing Bot-messaged worker c1e526d4 must appear in dispatchedWorkers");
    assert.equal(sft.status, "running");
    assert.equal(sft.taskTitle, "sft · c1e526d");
    assert.equal(sft.workspaceName, "sft");
  });

  it("applies built-in interruption judgment for OS notifications without requiring a manual focus toggle", () => {
    assert.equal(shouldSendWorkerNotification("completed", "low"), false);
    assert.equal(shouldSendWorkerNotification("completed", "medium"), false);
    assert.equal(shouldSendWorkerNotification("completed", "high"), true);
    assert.equal(shouldSendWorkerNotification("failed", "low"), true);
    assert.equal(shouldSendWorkerNotification("needs_input", "low"), true);
  });

  it("coalesces concurrent non-urgent completions into one batched wake while flushing failures immediately", async () => {
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const paseo = makeMockPaseo({ sentPrompts });
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const waker = new CommanderWaker({ coalesceMs: 60 });

    try {
      const p1 = waker.wake(paseo, settings, {
        botAgentId: "bot-main",
        workerAgentId: "w-1",
        hostId: "srv_dev",
        hostLabel: "dev",
        workspaceId: "wks_1",
        workspaceName: "track-1",
        taskTitle: "Track 1",
        status: "completed",
        riskLevel: "medium",
        summary: "Track 1 done",
      });
      const p2 = waker.wake(paseo, settings, {
        botAgentId: "bot-main",
        workerAgentId: "w-2",
        hostId: "srv_dev",
        hostLabel: "dev",
        workspaceId: "wks_2",
        workspaceName: "track-2",
        taskTitle: "Track 2",
        status: "completed",
        riskLevel: "low",
        summary: "Track 2 done",
      });

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1, "sent");
      assert.equal(r2, "sent");
      assert.equal(sentPrompts.length, 1, "two concurrent completions must coalesce into 1 wake");
      assert.match(sentPrompts[0]!.prompt, /Batched Auto-Report \(2\)/);
      assert.match(sentPrompts[0]!.prompt, /Track 1/);
      assert.match(sentPrompts[0]!.prompt, /Track 2/);

      // Urgent failure flushes immediately even with a long coalesce window
      const slowWaker = new CommanderWaker({ coalesceMs: 30_000 });
      try {
        const urgentRes = await slowWaker.wake(paseo, settings, {
          botAgentId: "bot-main",
          workerAgentId: "w-3",
          hostId: "srv_dev",
          hostLabel: "dev",
          workspaceId: "wks_3",
          workspaceName: "sft",
          taskTitle: "SFT Job",
          status: "failed",
          riskLevel: "low",
          summary: "CUDA OOM",
        });
        assert.equal(urgentRes, "sent");
        assert.equal(sentPrompts.length, 2);
        assert.match(sentPrompts[1]!.prompt, /Single-Turn Autonomous Closure/);
      } finally {
        slowWaker.dispose();
      }
    } finally {
      waker.dispose();
    }
  });

  it("auto-clears worker workspace attention on clean completion but preserves it on failure", async () => {
    const { dir, file } = await makeTempStoragePath("clear-attn");
    let nowMs = Date.parse("2026-12-08T11:20:00Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const notices: Array<{ title: string; body: string }> = [];
    const clearedAgents: string[] = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const states = new Map<string, MockRemoteWorkerState>([
      [
        "worker-ok",
        {
          agentId: "worker-ok",
          workspaceId: "wks_ok",
          cwd: "/data/ok",
          provider: "claude",
          model: "sonnet-4",
          title: "Clean Completion",
          labels: {},
          archivedAt: null,
          status: "idle",
          requiresAttention: true,
          attentionReason: "finished",
          pendingPermissions: 0,
          updatedAt: "2026-12-08T11:20:10Z",
          recentMessages: [
            { type: "assistant_message", text: "All tests passed." },
          ],
        },
      ],
      [
        "worker-err",
        {
          agentId: "worker-err",
          workspaceId: "wks_err",
          cwd: "/data/err",
          provider: "claude",
          model: "sonnet-4",
          title: "Failed Job",
          labels: {},
          archivedAt: null,
          status: "error",
          requiresAttention: true,
          attentionReason: "error",
          pendingPermissions: 0,
          updatedAt: "2026-12-08T11:20:10Z",
          recentMessages: [
            { type: "assistant_message", text: "Process exited with code 1." },
          ],
        },
      ],
    ]);

    const bridgeAc = attachBridgeHandler(bridge, (cmd) => {
      const s = states.get(String(cmd.payload.agentId));
      return s ? { ...s, recentMessages: [...s.recentMessages] } : null;
    });

    const waker = new CommanderWaker({ now: () => nowMs });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications(notices),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        now: () => nowMs,
        appendCard: async () => {},
        clearAttention: async ({ agentId }) => {
          clearedAgents.push(agentId);
          return true;
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_ok",
        workspaceName: "ok",
        agentId: "worker-ok",
        botAgentId: "bot-main",
        taskTitle: "Clean Completion",
        riskLevel: "medium",
        provider: "claude/sonnet-4",
        observedRunning: true,
      });
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_err",
        workspaceName: "err",
        agentId: "worker-err",
        botAgentId: "bot-main",
        taskTitle: "Failed Job",
        riskLevel: "medium",
        provider: "claude/sonnet-4",
        observedRunning: true,
      });

      await monitor.pollNow();
      assert.deepEqual(
        clearedAgents,
        ["worker-ok"],
        "must clear attention only for cleanly completed workers and preserve it on failures",
      );
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("stays completely silent on user-driven external sessions (completions, needs_input, AND failures), records deduped direct activity, and preserves unread dots", async () => {
    const { dir, file } = await makeTempStoragePath("external-quiet");
    let nowMs = Date.parse("2026-12-09T03:10:00Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const notices: Array<{ title: string; body: string }> = [];
    const cards: Array<Record<string, unknown>> = [];
    const clearedAgents: string[] = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const states = new Map<string, MockRemoteWorkerState>([
      [
        "direct-chat",
        {
          agentId: "direct-chat",
          workspaceId: "wks_easygraph",
          cwd: "/cfs/hot_graphv3",
          provider: "pi",
          model: "opus-5.5",
          title: "接续pi session",
          labels: {},
          archivedAt: null,
          status: "running",
          requiresAttention: true,
          attentionReason: "permission",
          pendingPermissions: 1,
          updatedAt: "2026-12-09T03:10:05Z",
          recentMessages: [
            { type: "user_message", text: "跑一下 verify_hot_graph_cycle.py" },
          ],
        },
      ],
      [
        "direct-crash",
        {
          agentId: "direct-crash",
          workspaceId: "wks_train",
          cwd: "/cfs/event_relation",
          provider: "claude",
          model: "sonnet-4",
          title: "SFT Training",
          labels: {},
          archivedAt: null,
          status: "error",
          requiresAttention: true,
          attentionReason: "error",
          pendingPermissions: 0,
          updatedAt: "2026-12-09T03:10:10Z",
          recentMessages: [
            { type: "assistant_message", text: "CUDA OOM on rank 0." },
          ],
        },
      ],
    ]);

    const bridgeAc = attachBridgeHandler(bridge, (cmd) => {
      const s = states.get(String(cmd.payload.agentId));
      return s ? { ...s, recentMessages: [...s.recentMessages] } : null;
    });

    const waker = new CommanderWaker({ now: () => nowMs });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications(notices),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        now: () => nowMs,
        appendCard: async (_p, _b, c) => {
          cards.push(c as unknown as Record<string, unknown>);
        },
        clearAttention: async ({ agentId }) => {
          clearedAgents.push(agentId);
          return true;
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.adoptRunningWorkers([
        {
          hostId: remoteHostId,
          hostLabel: "VM-8-247-tencentos",
          workspaceId: "wks_easygraph",
          workspaceName: "master流程接入easygraph",
          agentId: "direct-chat",
          botAgentId: "bot-main",
          taskTitle: "接续pi session",
          provider: "pi/opus-5.5",
          status: "running",
          source: "external",
        },
      ]);

      // 1) needs_input on external session must NOT interrupt Personal Bot
      await monitor.pollNow();
      assert.equal(cards.length, 0);
      assert.equal(sentPrompts.length, 0);
      assert.equal(notices.length, 0);

      // 2) Turn 1 completes -> still 0 cards, 0 wakes, 0 attention clears, but recorded in direct activity
      nowMs += 20_000;
      const direct = states.get("direct-chat")!;
      direct.status = "idle";
      direct.requiresAttention = true;
      direct.attentionReason = "finished";
      direct.pendingPermissions = 0;
      direct.updatedAt = "2026-12-09T03:10:25Z";
      direct.recentMessages.push({
        type: "assistant_message",
        text: "只读抽检遇到灰度拒连。",
      });

      await monitor.pollNow();
      assert.equal(cards.length, 0, "external completion must not emit DispatchCard");
      assert.equal(sentPrompts.length, 0, "external completion must not wake commander");
      assert.equal(clearedAgents.length, 0, "external completion must preserve native unread dot");
      assert.equal(monitor.listTracked().length, 0);
      assert.equal(monitor.listRecentDirectActivity().length, 1);
      assert.match(monitor.listRecentDirectActivity()[0]!.summary ?? "", /灰度拒连/);

      // 3) Turn 2 in the same direct session completes -> overwrites (dedupes) direct activity to 1 entry
      nowMs += 30_000;
      monitor.adoptRunningWorkers([
        {
          hostId: remoteHostId,
          hostLabel: "VM-8-247-tencentos",
          workspaceId: "wks_easygraph",
          workspaceName: "master流程接入easygraph",
          agentId: "direct-chat",
          botAgentId: "bot-main",
          taskTitle: "接续pi session",
          provider: "pi/opus-5.5",
          status: "running",
          source: "external",
        },
      ]);
      direct.updatedAt = "2026-12-09T03:10:55Z";
      direct.recentMessages.push(
        { type: "user_message", text: "重跑抽检" },
        { type: "assistant_message", text: "重跑抽检全部通过！" },
      );

      await monitor.pollNow();
      assert.equal(cards.length, 0);
      assert.equal(sentPrompts.length, 0);
      assert.equal(monitor.listRecentDirectActivity().length, 1, "direct activity must dedupe per session");
      assert.match(monitor.listRecentDirectActivity()[0]!.summary ?? "", /全部通过/);

      // 4) Failures on an unmanaged external session stay completely silent (never wake Vesper)
      nowMs += 10_000;
      monitor.adoptRunningWorkers([
        {
          hostId: remoteHostId,
          hostLabel: "VM-8-247-tencentos",
          workspaceId: "wks_train",
          workspaceName: "sft",
          agentId: "direct-crash",
          botAgentId: "bot-main",
          taskTitle: "SFT Training",
          provider: "claude/sonnet-4",
          status: "running",
          source: "external",
        },
      ]);
      await monitor.pollNow();
      assert.equal(cards.length, 0, "must NOT emit DispatchCard for unmanaged session failure");
      assert.equal(sentPrompts.length, 0, "must NOT wake Vesper for unmanaged session failure");
      assert.equal(notices.length, 0, "must NOT send OS notification for unmanaged session failure");
      assert.equal(clearedAgents.length, 0);
      assert.equal(monitor.listTracked().length, 0, "unmanaged failed session must be evicted after silent drop");
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("detects mid-round direct user takeover in a Bot-dispatched worker and suppresses stale auto-report", async () => {
    const { dir, file } = await makeTempStoragePath("takeover");
    let nowMs = Date.parse("2026-12-09T03:20:00Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const notices: Array<{ title: string; body: string }> = [];
    const cards: Array<Record<string, unknown>> = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const workerState: MockRemoteWorkerState = {
      agentId: "worker-takeover",
      workspaceId: "wks_takeover",
      cwd: "/cfs/hot_graphv3",
      provider: "pi",
      model: "opus-5.5",
      title: "Takeover Test",
      labels: {},
      archivedAt: null,
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      pendingPermissions: 0,
      updatedAt: "2026-12-09T03:20:30Z",
      recentMessages: [
        { type: "user_message", text: "Bot sent initial check prompt" },
        { type: "assistant_message", text: "Initial check done." },
        // User jumped into the session directly and drove the next turn themselves
        { type: "user_message", text: "我直接在这里改一下脚本再跑一遍" },
        { type: "assistant_message", text: "已按你的直接指令改完并跑通。" },
      ],
    };

    const bridgeAc = attachBridgeHandler(bridge, () => ({
      ...workerState,
      recentMessages: [...workerState.recentMessages],
    }));

    const waker = new CommanderWaker({ now: () => nowMs });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications(notices),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        now: () => nowMs,
        appendCard: async (_p, _b, c) => {
          cards.push(c as unknown as Record<string, unknown>);
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_takeover",
        workspaceName: "hot_graphv3",
        agentId: "worker-takeover",
        botAgentId: "bot-main",
        taskTitle: "Takeover Test",
        provider: "pi/opus-5.5",
        observedRunning: true,
        baselineUserText: "Previous old prompt",
        dispatchedPrompt: "Bot sent initial check prompt",
      });

      await monitor.pollNow();
      assert.equal(cards.length, 0, "user takeover must suppress stale DispatchCard");
      assert.equal(sentPrompts.length, 0, "user takeover must suppress stale commander wake");
      assert.equal(monitor.listTracked().length, 0);
      assert.equal(monitor.listRecentDirectActivity().length, 1);
      assert.match(monitor.listRecentDirectActivity()[0]!.summary ?? "", /已按你的直接指令改完/);
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("tracks local Bot-initiated turns per-round and preserves external source across restart", async () => {
    const { dir, file } = await makeTempStoragePath("local-turn-and-persist");
    const nowMs = Date.parse("2026-12-09T03:30:00Z");
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const bridge1 = new MultiHostBridge();
    const waker1 = new CommanderWaker({ now: () => nowMs });
    const monitor1 = new RemoteWorkerMonitor(
      async () => settings,
      bridge1,
      makeMockNotifications([]),
      waker1,
      { storagePath: file, pollIntervalMs: 60_000, now: () => nowMs },
    );

    try {
      // Local turn tracking: Bot round 1 is active and consumed once; user round 2 is NOT marked
      monitor1.markLocalBotTurn("local-worker-1", "bot-main");
      assert.equal(monitor1.isLocalBotTurnActive("local-worker-1"), true);
      const consumed = monitor1.consumeLocalBotTurn("local-worker-1");
      assert.equal(consumed?.botAgentId, "bot-main");
      assert.equal(monitor1.isLocalBotTurnActive("local-worker-1"), false);
      assert.equal(monitor1.consumeLocalBotTurn("local-worker-1"), null);

      // Persist an external adopted worker and reload into monitor2 -> source must stay "external"
      monitor1.adoptRunningWorkers([
        {
          hostId: "srv_remote",
          hostLabel: "remote",
          workspaceId: "wks_ext",
          workspaceName: "ext",
          agentId: "ext-agent-1",
          botAgentId: "bot-main",
          taskTitle: "User Direct Session",
          provider: "pi/opus-5.5",
          status: "running",
          source: "external",
        },
      ]);
      await monitor1.flush();
    } finally {
      monitor1.dispose();
      waker1.dispose();
      bridge1.dispose();
    }

    const bridge2 = new MultiHostBridge();
    const waker2 = new CommanderWaker({ now: () => nowMs });
    const monitor2 = new RemoteWorkerMonitor(
      async () => settings,
      bridge2,
      makeMockNotifications([]),
      waker2,
      { storagePath: file, pollIntervalMs: 60_000, now: () => nowMs },
    );

    try {
      await monitor2.flush();
      const restored = monitor2.listTracked();
      assert.equal(restored.length, 1);
      assert.equal(restored[0]!.source, "external");
    } finally {
      monitor2.dispose();
      waker2.dispose();
      bridge2.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("blocks messageWorkerAcrossHosts on running workers or uninspected direct user activity until inspected or forced", async () => {
    const { dir, file } = await makeTempStoragePath("pre-write-guard");
    let nowMs = Date.parse("2026-12-09T03:45:00Z");
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts: [] });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";
    const delivered: string[] = [];

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const workerState: MockRemoteWorkerState = {
      agentId: "worker-guard",
      workspaceId: "wks_guard",
      cwd: "/cfs/hot_graphv3",
      provider: "pi",
      model: "opus-5.5",
      title: "Guard Test",
      labels: {},
      archivedAt: null,
      status: "running",
      requiresAttention: false,
      attentionReason: null,
      pendingPermissions: 0,
      updatedAt: "2026-12-09T03:45:05Z",
      recentMessages: [
        { type: "user_message", text: "我正在会话里直接跑抽检" },
      ],
    };

    const bridgeAc = attachBridgeHandler(bridge, (cmd) => {
      if (cmd.action === "inspect-worker") {
        return { ...workerState, recentMessages: [...workerState.recentMessages] };
      }
      if (cmd.action === "message-worker") {
        delivered.push(String(cmd.payload.prompt));
        return { ok: true };
      }
      throw new Error(`Unexpected action ${cmd.action}`);
    });

    const waker = new CommanderWaker({ now: () => nowMs });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications([]),
      waker,
      { storagePath: file, pollIntervalMs: 60_000, now: () => nowMs },
    );

    try {
      // 1) Busy running session -> blocked with worker_busy
      const busyRes = await messageWorkerAcrossHosts(paseo, bridge, {
        hostQuery: remoteHostId,
        agentId: "worker-guard",
        prompt: "Proceed with next step",
        botAgentId: "bot-main",
        getUnseenDirectActivity: (h, a) => monitor.getUnseenDirectActivity(h, a),
      });
      assert.equal(busyRes.ok, false);
      assert.equal(busyRes.blocked, "worker_busy");
      assert.equal(delivered.length, 0);

      // 2) Session finishes user direct turn -> idle, but uninspected direct user activity -> blocked
      nowMs += 15_000;
      workerState.status = "idle";
      workerState.updatedAt = "2026-12-09T03:45:20Z";
      workerState.recentMessages.push({
        type: "assistant_message",
        text: "抽检已完成并全部通过。",
      });
      monitor.recordDirectActivity({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_guard",
        workspaceName: "hot_graphv3",
        agentId: "worker-guard",
        taskTitle: "Guard Test",
        finishedAt: workerState.updatedAt,
        summary: "抽检已完成并全部通过。",
      });

      const directRes = await messageWorkerAcrossHosts(paseo, bridge, {
        hostQuery: remoteHostId,
        agentId: "worker-guard",
        prompt: "请跑一下抽检",
        botAgentId: "bot-main",
        getUnseenDirectActivity: (h, a) => monitor.getUnseenDirectActivity(h, a),
      });
      assert.equal(directRes.ok, false);
      assert.equal(directRes.blocked, "direct_user_activity");
      assert.equal(delivered.length, 0);

      // 3) Bot inspects worker -> marks inspected -> follow-up succeeds cleanly!
      nowMs += 5_000;
      monitor.markInspected(remoteHostId, "worker-guard");
      const okRes = await messageWorkerAcrossHosts(paseo, bridge, {
        hostQuery: remoteHostId,
        agentId: "worker-guard",
        prompt: "抽检通过了，继续下一步吧",
        botAgentId: "bot-main",
        getUnseenDirectActivity: (h, a) => monitor.getUnseenDirectActivity(h, a),
        onSent: (h, a) => {
          monitor.markInspected(h, a);
          monitor.clearDirectActivity(h, a);
        },
      });
      assert.equal(okRes.ok, true);
      assert.deepEqual(delivered, ["抽检通过了，继续下一步吧"]);

      // 4) Even if busy, explicit force: true bypasses guard when user explicitly requested steering
      workerState.status = "running";
      const forcedRes = await messageWorkerAcrossHosts(paseo, bridge, {
        hostQuery: remoteHostId,
        agentId: "worker-guard",
        prompt: "强制纠偏一下",
        botAgentId: "bot-main",
        force: true,
        getUnseenDirectActivity: (h, a) => monitor.getUnseenDirectActivity(h, a),
      });
      assert.equal(forcedRes.ok, true);
      assert.equal(delivered.length, 2);
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("tracks explicit session handoff and release lifecycle across local and remote hosts", async () => {
    const { dir, file } = await makeTempStoragePath("explicit-handoff");
    const nowMs = Date.parse("2026-12-09T03:55:00Z");
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const bridge = new MultiHostBridge();
    const waker = new CommanderWaker({ now: () => nowMs });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications([]),
      waker,
      { storagePath: file, pollIntervalMs: 60_000, now: () => nowMs },
    );

    try {
      // Hand off a running remote session -> appears in managed keys as dispatched
      monitor.markHandedOff("srv_remote", "ag_remote");
      monitor.track({
        hostId: "srv_remote",
        hostLabel: "dev",
        workspaceId: "wks_1",
        workspaceName: "proj",
        agentId: "ag_remote",
        botAgentId: "bot-main",
        taskTitle: "Remote Job",
        observedRunning: true,
      });
      monitor.markLocalBotTurn("ag_local", "bot-main");

      const managed = monitor.listManagedSessionKeys("srv_local");
      assert.ok(managed.includes("srv_remote:ag_remote"));
      assert.ok(managed.includes("srv_local:ag_local"));

      // Release remote session -> removed from managed keys and downgraded to external
      monitor.releaseSession("srv_remote", "ag_remote");
      assert.ok(!monitor.listManagedSessionKeys("srv_local").includes("srv_remote:ag_remote"));
      assert.equal(monitor.listTracked()[0]?.source, "external");

      // Release local session -> local Bot turn cleared too
      monitor.releaseSession("srv_local", "ag_local");
      assert.equal(monitor.isLocalBotTurnActive("ag_local"), false);
      assert.ok(!monitor.listManagedSessionKeys("srv_local").includes("srv_local:ag_local"));
      assert.equal(monitor.isSessionReleased("srv_local", "ag_local"), true);

      // Instant real-time ownership reconciliation when user sends directly in an idle handed-off session
      monitor.markHandedOff("srv_remote", "ag_idle_handed");
      assert.ok(monitor.listManagedSessionKeys("srv_local").includes("srv_remote:ag_idle_handed"));
      const idleTakeover = monitor.reconcileActiveSession({
        hostId: "srv_remote",
        isLocal: false,
        agentId: "ag_idle_handed",
        status: "running",
        latestUserMessage: "我直接在这里发一条新消息",
      });
      assert.deepEqual(idleTakeover, { managed: false, changed: true });
      assert.ok(!monitor.listManagedSessionKeys("srv_local").includes("srv_remote:ag_idle_handed"));

      // Genuine active Bot-dispatched remote round stays managed, until user sends a different prompt mid-round
      monitor.track({
        hostId: "srv_remote",
        hostLabel: "dev",
        workspaceId: "wks_2",
        workspaceName: "proj",
        agentId: "ag_bot_round",
        botAgentId: "bot-main",
        taskTitle: "Bot Round",
        observedRunning: true,
        dispatchedPrompt: "Vesper dispatched prompt",
      });
      assert.deepEqual(
        monitor.reconcileActiveSession({
          hostId: "srv_remote",
          isLocal: false,
          agentId: "ag_bot_round",
          status: "running",
          latestUserMessage: "Vesper dispatched prompt",
        }),
        { managed: true, changed: false },
      );
      assert.deepEqual(
        monitor.reconcileActiveSession({
          hostId: "srv_remote",
          isLocal: false,
          agentId: "ag_bot_round",
          status: "running",
          latestUserMessage: "我自己插一句接管这个任务",
        }),
        { managed: false, changed: true },
      );
      assert.ok(!monitor.listManagedSessionKeys("srv_local").includes("srv_remote:ag_bot_round"));

      // Local active Bot turn stays managed for its own prompt, but flips immediately if user sends a different prompt
      monitor.markLocalBotTurn("ag_local_round", "bot-main", {
        localHostId: "srv_local",
        dispatchedPrompt: "Vesper local prompt",
      });
      assert.deepEqual(
        monitor.reconcileActiveSession({
          hostId: "srv_local",
          isLocal: true,
          agentId: "ag_local_round",
          status: "running",
          latestUserMessage: "Vesper local prompt",
        }),
        { managed: true, changed: false },
      );
      assert.deepEqual(
        monitor.reconcileActiveSession({
          hostId: "srv_local",
          isLocal: true,
          agentId: "ag_local_round",
          status: "running",
          latestUserMessage: "本地对话我自己接管一下",
        }),
        { managed: false, changed: true },
      );
      assert.equal(monitor.isLocalBotTurnActive("ag_local_round"), false);
      assert.ok(!monitor.listManagedSessionKeys("srv_local").includes("srv_local:ag_local_round"));
    } finally {
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("persists managed/released ownership across plugin reloads and keeps remote workers managed after round completion", async () => {
    const { dir, file } = await makeTempStoragePath("persist-managed");
    let nowMs = Date.parse("2026-12-09T07:00:00Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    let remoteState: MockRemoteWorkerState = {
      agentId: "ag_mvp",
      workspaceId: "wks_mvp",
      cwd: "/data/mvp",
      provider: "claude",
      model: "gemini-4-neon[1m]",
      title: "Global consolidation MVP",
      labels: {},
      archivedAt: null,
      status: "running",
      requiresAttention: false,
      attentionReason: null,
      pendingPermissions: 0,
      updatedAt: "2026-12-09T07:05:00Z",
      recentMessages: [{ type: "user_message", text: "Build MVP" }],
    };

    const bridgeAc = attachBridgeHandler(bridge, (cmd) => {
      if (cmd.action === "inspect-worker") return { ...remoteState };
      if (cmd.action === "message-worker") {
        // Verify pre-tracking happened BEFORE send executes (no race with live WS syncOwnership)
        return { ok: true };
      }
      return null;
    });

    const waker1 = new CommanderWaker({ coalesceMs: 0 });
    const monitor1 = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications([]),
      waker1,
      { storagePath: file, pollIntervalMs: 60_000, now: () => nowMs },
    );

    const waker2 = new CommanderWaker({ coalesceMs: 0 });
    let monitor2: RemoteWorkerMonitor | null = null;
    const waker3 = new CommanderWaker({ coalesceMs: 0 });
    let monitor3: RemoteWorkerMonitor | null = null;

    try {
      // 1. Dispatch remote worker and release another session, then flush and simulate plugin reload
      monitor1.attachPaseo(paseo);
      monitor1.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_mvp",
        workspaceName: "mvp",
        agentId: "ag_mvp",
        botAgentId: "bot-main",
        taskTitle: "Global consolidation MVP",
        observedRunning: true,
        dispatchedPrompt: "Build MVP",
      });
      monitor1.releaseSession(remoteHostId, "ag_manual");
      await monitor1.flush();
      monitor1.dispose();
      waker1.dispose();

      // 2. Reload #1: while ag_mvp finishes its round and transitions to idle, it must STAY managed
      monitor2 = new RemoteWorkerMonitor(
        async () => settings,
        bridge,
        makeMockNotifications([]),
        waker2,
        { storagePath: file, pollIntervalMs: 60_000, now: () => nowMs },
      );
      monitor2.attachPaseo(paseo);
      await monitor2.ensureReady();
      assert.ok(monitor2.listManagedSessionKeys("srv_local").includes(`${remoteHostId}:ag_mvp`));
      assert.equal(monitor2.isSessionReleased(remoteHostId, "ag_manual"), true);

      // Worker completes its round -> removed from active tracked-workers.json, stays in managed-sessions.json
      nowMs += 60_000;
      remoteState = {
        ...remoteState,
        status: "idle",
        requiresAttention: true,
        attentionReason: "finished",
        updatedAt: "2026-12-09T07:47:06Z",
        recentMessages: [
          { type: "user_message", text: "Build MVP" },
          { type: "assistant_message", text: "MVP completed and verified." },
        ],
      };
      await monitor2.pollNow();
      await monitor2.flush();

      assert.equal(monitor2.listTracked().length, 0);
      assert.ok(
        monitor2.listManagedSessionKeys("srv_local").includes(`${remoteHostId}:ag_mvp`),
        "Completed Bot-dispatched remote worker must stay managed after round finishes",
      );

      // Verify pre-tracking on follow-up messageWorkerAcrossHosts avoids false takeover race
      let reconciledDuringSend: { managed: boolean; changed: boolean } | null = null;
      const followUpRes = await messageWorkerAcrossHosts(paseo, bridge, {
        hostQuery: remoteHostId,
        agentId: "ag_mvp",
        prompt: "Proceed with phase 2",
        botAgentId: "bot-main",
        onRemoteMessaged: (w) => {
          monitor2!.track(w);
          reconciledDuringSend = monitor2!.reconcileActiveSession({
            hostId: remoteHostId,
            isLocal: false,
            agentId: "ag_mvp",
            status: "running",
            latestUserMessage: "Proceed with phase 2",
          });
        },
        onRemoteMessageFailed: (h, a) => monitor2!.untrack(h, a),
      });
      assert.equal(followUpRes.ok, true);
      assert.deepEqual(reconciledDuringSend, { managed: true, changed: false });

      await monitor2.flush();
      monitor2.dispose();
      waker2.dispose();

      // 3. Reload #2 after worker is idle: verify persisted managed-sessions.json survives reload
      monitor3 = new RemoteWorkerMonitor(
        async () => settings,
        bridge,
        makeMockNotifications([]),
        waker3,
        { storagePath: file, pollIntervalMs: 60_000, now: () => nowMs },
      );
      await monitor3.ensureReady();
      assert.ok(monitor3.listManagedSessionKeys("srv_local").includes(`${remoteHostId}:ag_mvp`));
      assert.equal(monitor3.isSessionReleased(remoteHostId, "ag_manual"), true);
    } finally {
      bridgeAc.abort();
      monitor2?.dispose();
      monitor3?.dispose();
      waker2.dispose();
      waker3.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("identifies delegated subagents and prunes them from active worker tracking", async () => {
    assert.equal(
      isDelegatedSubagent({
        labels: { [PASEO_PARENT_AGENT_LABEL]: "c645564f-17ec-4b96-accc-e277824eb7bd" },
      }),
      true,
    );
    assert.equal(isDelegatedSubagent({ parentAgentId: "parent-1" }), true);
    assert.equal(isDelegatedSubagent({ internal: true }), true);
    assert.equal(
      isDelegatedSubagent({
        labels: { [BOT_DISPATCHED_BY_LABEL]: "bot-main" },
      }),
      false,
    );
    assert.equal(isDelegatedSubagent({ labels: {} }), false);

    const { dir, file } = await makeTempStoragePath("prune-subagent");
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts: [] });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";
    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const bridgeAc = attachBridgeHandler(bridge, () => ({
      agentId: "ag_sub",
      workspaceId: "wks_1",
      cwd: "/data/repo",
      provider: "pi",
      model: "opus-5.5",
      title: "obs fix review: state",
      labels: { [PASEO_PARENT_AGENT_LABEL]: "c645564f-17ec-4b96-accc-e277824eb7bd" },
      archivedAt: null,
      status: "running",
      requiresAttention: false,
      attentionReason: null,
      pendingPermissions: 0,
      updatedAt: "2026-12-09T08:50:00Z",
      recentMessages: [],
    }));

    const waker = new CommanderWaker({ coalesceMs: 0 });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications([]),
      waker,
      { storagePath: file, pollIntervalMs: 60_000 },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.adoptRunningWorkers([
        {
          hostId: remoteHostId,
          hostLabel: "VM-8-247-tencentos",
          workspaceId: "wks_1",
          workspaceName: "repo",
          agentId: "ag_sub",
          botAgentId: "bot-main",
          taskTitle: "obs fix review: state",
          provider: "pi/opus-5.5",
          status: "running",
          source: "external",
        },
      ]);
      assert.equal(monitor.listTracked().length, 1);

      await monitor.pollNow();
      await monitor.flush();
      assert.equal(monitor.listTracked().length, 0);
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("defers parent worker completion report while delegated subagents are still running", async () => {
    const { dir, file } = await makeTempStoragePath("defer-parent-subagents");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const cards: DispatchCardData[] = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";
    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    let activeSubagentCount = 2;
    let updatedAt = "2026-12-09T08:52:02Z";
    let assistantText = "State review passed; waiting for algorithm and concurrency reviewers.";

    const bridgeAc = attachBridgeHandler(bridge, () => ({
      agentId: "ag_parent",
      workspaceId: "wks_1",
      cwd: "/data/hot_graphv3",
      provider: "pi",
      model: "opus-5.5",
      title: "Observe lock wait fix",
      labels: {},
      archivedAt: null,
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      pendingPermissions: 0,
      activeSubagentCount,
      backgroundWorkCount: 0,
      updatedAt,
      recentMessages: [{ type: "assistant_message", text: assistantText }],
    }));

    const waker = new CommanderWaker({ coalesceMs: 0 });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications([]),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        appendCard: async (_p, _b, data) => {
          cards.push(data);
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_1",
        workspaceName: "hot_graphv3",
        agentId: "ag_parent",
        botAgentId: "bot-main",
        taskTitle: "Observe lock wait fix",
        observedRunning: true,
      });

      // Poll #1: parent is idle between subagent callbacks, 2 subagents still running -> NO report
      await monitor.pollNow();
      assert.equal(cards.length, 0);
      assert.equal(sentPrompts.length, 0);
      assert.equal(monitor.listTracked().length, 1);

      // Poll #2: all subagents finished and parent synthesized final answer -> report ONCE
      activeSubagentCount = 0;
      updatedAt = "2026-12-09T08:58:10Z";
      assistantText = "All 3 reviews passed and full test suite is green.";
      await monitor.pollNow();
      assert.equal(cards.length, 1);
      assert.equal(cards[0]!.status, "completed");
      assert.equal(sentPrompts.length, 1);
      assert.equal(monitor.listTracked().length, 0);
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps an idle managed session managed on subagent/background wakeups without a new user message, but releases on genuine user prompt", async () => {
    const { dir, file } = await makeTempStoragePath("subagent-wakeup-ownership");
    const nowMs = Date.parse("2026-12-09T09:00:00Z");
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const bridge = new MultiHostBridge();
    const waker = new CommanderWaker({ coalesceMs: 0 });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications([]),
      waker,
      { storagePath: file, pollIntervalMs: 60_000, now: () => nowMs },
    );

    try {
      const hostId = "srv_U6vcWvLIk8pd";
      const agentId = "c645564f-17ec-4b96-accc-e277824eb7bd";
      const key = `${hostId}:${agentId}`;

      // Session is managed (idle, not in active tracked map) with baseline prompt + lastUserMessageAt
      monitor.markHandedOff(hostId, agentId, {
        promptPrefix: "Proceed with Option A — run all 3 reviews",
        lastUserMessageAt: "2026-12-09T07:48:32.080Z",
      });

      // 1. Subagent callback wakes parent without a new user message -> reconcileActiveSession keeps managed!
      assert.deepEqual(
        monitor.reconcileActiveSession({
          hostId,
          isLocal: false,
          agentId,
          status: "running",
          latestUserMessage: "Proceed with Option A — run all 3 reviews",
        }),
        { managed: true, changed: false },
      );

      // 2. Ambient discovery sees parent running with null/omitted lastUserMessageAt
      //    (matching PluginAgentSnapshot from api.agents.list()) -> adopts as "dispatched", NOT "external"!
      monitor.adoptRunningWorkers([
        {
          hostId,
          hostLabel: "VM-8-247-tencentos",
          workspaceId: "wks_d73fad04f9d375f9",
          workspaceName: "hot_graphv3",
          agentId,
          botAgentId: "bot-main",
          taskTitle: "Observe lock wait fix",
          provider: "pi/opus-5.5",
          status: "running",
          source: "external",
          lastUserMessageAt: null,
        },
      ]);
      assert.equal(monitor.listTracked()[0]?.source, "dispatched");
      assert.ok(monitor.listManagedSessionKeys("srv_local").includes(key));
      assert.equal(monitor.isSessionReleased(hostId, agentId), false);

      // 3. Genuine direct user message in that session -> immediately releases!
      assert.deepEqual(
        monitor.reconcileActiveSession({
          hostId,
          isLocal: false,
          agentId,
          status: "running",
          latestUserMessage: "停一下，我自己来改这个锁",
        }),
        { managed: false, changed: true },
      );
      assert.ok(!monitor.listManagedSessionKeys("srv_local").includes(key));
      assert.equal(monitor.isSessionReleased(hostId, agentId), true);

      // 4. Separate managed idle session where user sends a new message (newer lastUserMessageAt) -> ambient adopt releases it
      const ag2 = "ag_user_resumed";
      monitor.markHandedOff(hostId, ag2, {
        promptPrefix: "Initial bot task",
        lastUserMessageAt: "2026-12-09T08:00:00.000Z",
      });
      monitor.adoptRunningWorkers([
        {
          hostId,
          hostLabel: "VM-8-247-tencentos",
          workspaceId: "wks_2",
          workspaceName: "repo",
          agentId: ag2,
          botAgentId: "bot-main",
          taskTitle: "User resumed",
          provider: "claude/opus-5.5",
          status: "running",
          source: "external",
          lastUserMessageAt: "2026-12-09T09:05:00.000Z",
        },
      ]);
      assert.equal(monitor.isSessionReleased(hostId, ag2), true);
      assert.ok(!monitor.listManagedSessionKeys("srv_local").includes(`${hostId}:${ag2}`));
    } finally {
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("defers premature completion during the subagent-finish to parent-wakeup callback gap and reports once on real completion", async () => {
    const { dir, file } = await makeTempStoragePath("subagent-callback-gap");
    let nowMs = Date.parse("2026-12-09T10:07:15.000Z");
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const cards: DispatchCardData[] = [];
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    const waker = new CommanderWaker({
      coalesceMs: 0,
      now: () => nowMs,
    });

    const hostId = "srv_U6vcWvLIk8pd";
    const parentId = "c645564f-17ec-4b96-accc-e277824eb7bd";
    let inspectResult: { hostId: string; hostLabel: string } & Record<string, unknown> = {
      hostId,
      hostLabel: "VM-8-247-tencentos",
      agentId: parentId,
      workspaceId: "wks_d73fad04f9d375f9",
      cwd: "/cfs/hot_graphv3",
      provider: "pi",
      model: "opus-5.5",
      title: "Observe lock wait fix",
      labels: {},
      archivedAt: null,
      status: "idle",
      requiresAttention: false,
      attentionReason: null,
      pendingPermissions: 0,
      activeSubagentCount: 1,
      backgroundWorkCount: 0,
      latestSubagentUpdatedAt: "2026-12-09T10:07:14.000Z",
      updatedAt: "2026-12-09T10:07:10.378Z",
      recentMessages: [
        { type: "user_message", text: "Proceed with Option A" },
        { type: "assistant_message", text: "Round-2 state review: PASS_WITH_NOTES" },
      ],
    };

    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications([]),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        subagentCallbackGraceMs: 45_000,
        subagentSettleGraceMs: 15_000,
        now: () => nowMs,
        inspectWorker: async () => inspectResult,
        appendCard: async (_p, _b, card) => {
          cards.push(card);
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.track({
        hostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_d73fad04f9d375f9",
        workspaceName: "hot_graphv3",
        agentId: parentId,
        botAgentId: "bot-main",
        taskTitle: "Observe lock wait fix",
        provider: "pi/opus-5.5",
        observedRunning: true,
        dispatchedPrompt: "Proceed with Option A",
      });

      // 1. Subagent is actively running -> parent stays running
      await monitor.pollNow();
      assert.equal(cards.length, 0);
      assert.equal(sentPrompts.length, 0);

      // 2. Subagent finishes at 10:07:18.760Z; 1s later at 10:07:19.760Z Paseo has NOT yet
      //    woken parent (parent still idle, updatedAt 10:07:10.378Z, activeSubagentCount = 0).
      //    MUST NOT fire a premature COMPLETED report with the stale Round-2 state review!
      nowMs = Date.parse("2026-12-09T10:07:19.760Z");
      inspectResult = {
        ...inspectResult,
        status: "idle",
        activeSubagentCount: 0,
        latestSubagentUpdatedAt: "2026-12-09T10:07:18.760Z",
      };
      await monitor.pollNow();
      assert.equal(cards.length, 0, "must defer completion during subagent callback handoff gap");
      assert.equal(sentPrompts.length, 0);
      assert.equal(monitor.listTracked().length, 1);

      // 3. Parent wakes up at 10:07:20.623Z and runs to real completion at 10:27:27.077Z
      nowMs = Date.parse("2026-12-09T10:07:25.000Z");
      inspectResult = {
        ...inspectResult,
        status: "running",
        updatedAt: "2026-12-09T10:07:20.623Z",
      };
      await monitor.pollNow();
      assert.equal(cards.length, 0);

      // 4. Parent finishes final turn at 10:27:27.077Z (updatedAt > latestSubagentUpdatedAt) -> reports ONCE!
      nowMs = Date.parse("2026-12-09T10:27:30.000Z");
      inspectResult = {
        ...inspectResult,
        status: "idle",
        activeSubagentCount: 0,
        latestSubagentUpdatedAt: "2026-12-09T10:24:32.215Z",
        updatedAt: "2026-12-09T10:27:27.077Z",
        recentMessages: [
          { type: "user_message", text: "Proceed with Option A" },
          { type: "assistant_message", text: "Committed and pushed b735277 to origin and formal." },
        ],
      };
      await monitor.pollNow();
      assert.equal(cards.length, 1);
      assert.equal(cards[0]?.status, "completed");
      assert.match(cards[0]?.summary ?? "", /b735277/);
      assert.equal(sentPrompts.length, 1);
      assert.match(sentPrompts[0]!.prompt, /b735277/);
      assert.equal(monitor.listTracked().length, 0);
    } finally {
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not wake Vesper or emit DispatchCards when a managed worker pauses on ask_user_question, then reports normally on completion", async () => {
    const { dir, file } = await makeTempStoragePath("ask-user-question-silent");
    let nowMs = Date.parse("2026-12-09T11:00:00Z");
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const notices: Array<{ title: string; body: string }> = [];
    const cards: DispatchCardData[] = [];
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    const remoteHostId = "srv_U6vcWvLIk8pd";

    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const remoteState: MockRemoteWorkerState = {
      agentId: "q-worker",
      workspaceId: "wks_q",
      cwd: "/cfs/hot_graphv3",
      provider: "claude",
      model: "opus-4-6",
      title: "Schema Cleanup",
      labels: {},
      archivedAt: null,
      status: "idle",
      requiresAttention: true,
      attentionReason: "permission",
      pendingPermissions: 1,
      hasQuestionPermission: true,
      allPendingAreQuestions: true,
      updatedAt: "2026-12-09T11:00:05Z",
      recentMessages: [],
    };

    const bridgeAc = attachBridgeHandler(bridge, () => remoteState);
    const waker = new CommanderWaker({ coalesceMs: 0 });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      makeMockNotifications(notices),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        now: () => nowMs,
        appendCard: async (_paseo, _botId, card) => {
          cards.push(card);
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_q",
        workspaceName: "hot_graphv3",
        agentId: "q-worker",
        botAgentId: "bot-main",
        taskTitle: "Schema Cleanup",
        provider: "claude/opus-4-6",
      });

      // 1) Worker hits ask_user_question -> moves to needs_input without waking Vesper or emitting cards
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 0, "ask_user_question must NOT wake Vesper LLM");
      assert.equal(cards.length, 0, "ask_user_question must NOT append noisy DispatchCard");
      assert.equal(notices.length, 0, "ask_user_question must NOT fire duplicate OS notice");
      assert.equal(monitor.listTracked().length, 1);
      assert.equal(monitor.listTracked()[0]?.lastStatus, "needs_input");

      // 2) User answers the native choice box -> worker resumes running
      nowMs += 15_000;
      remoteState.status = "running";
      remoteState.requiresAttention = false;
      remoteState.attentionReason = null;
      remoteState.pendingPermissions = 0;
      remoteState.hasQuestionPermission = false;
      remoteState.allPendingAreQuestions = false;
      remoteState.updatedAt = "2026-12-09T11:00:20Z";
      await monitor.pollNow();
      assert.equal(sentPrompts.length, 0);
      assert.equal(monitor.listTracked()[0]?.lastStatus, "running");

      // 3) Worker finishes -> Vesper wakes normally to deliver final report
      nowMs += 30_000;
      remoteState.status = "idle";
      remoteState.requiresAttention = true;
      remoteState.attentionReason = "finished";
      remoteState.updatedAt = "2026-12-09T11:00:50Z";
      remoteState.recentMessages.push({
        type: "assistant_message",
        text: "Cleaned redundant prompt fields and verified tests.",
      });
      await monitor.pollNow();
      assert.equal(cards.length, 1);
      assert.equal(cards[0]?.status, "completed");
      assert.equal(sentPrompts.length, 1);
      assert.match(sentPrompts[0]!.prompt, /Cleaned redundant prompt fields/);
      assert.equal(monitor.listTracked().length, 0);
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("treats Paseo 0.21 waiting status as active and defers completion until truly idle", async () => {
    const { dir, file } = await makeTempStoragePath("waiting-status");
    const remoteHostId = "srv_remote_waiting";
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const paseo = makeMockPaseo({ sentPrompts });
    const bridge = new MultiHostBridge();
    bridge.updateAppHosts([
      { serverId: remoteHostId, label: "VM-8-247-tencentos", status: "online" },
    ]);

    const cards: DispatchCardData[] = [];
    const notices: Array<{ title: string; body: string }> = [];
    let nowMs = 1_760_020_000_000;

    const remoteState: Record<string, unknown> = {
      agentId: "wait-worker",
      workspaceId: "wks_wait",
      cwd: "/workspace/hot_graphv3",
      provider: "claude",
      model: "opus-4-6",
      title: "Waiting Worker",
      labels: {},
      archivedAt: null,
      status: "waiting",
      requiresAttention: false,
      attentionReason: null,
      pendingPermissions: 0,
      backgroundWorkCount: 0,
      updatedAt: "2026-12-14T03:00:05Z",
      recentMessages: [
        { type: "assistant_message", text: "Launched background evaluation job..." },
      ],
    };

    const bridgeAc = attachBridgeHandler(bridge, () => ({ ...remoteState }));
    const waker = new CommanderWaker({ coalesceMs: 0 });
    const monitor = new RemoteWorkerMonitor(
      async () => ({
        ...DEFAULT_PERSONAL_BOT_SETTINGS,
        autoReportWorkers: true,
        notifyOnWorkerEvent: true,
        autoWakeCommander: true,
      }),
      bridge,
      makeMockNotifications(notices),
      waker,
      {
        storagePath: file,
        pollIntervalMs: 60_000,
        now: () => nowMs,
        appendCard: async (_paseo, _botId, card) => {
          cards.push(card);
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);
      monitor.track({
        hostId: remoteHostId,
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_wait",
        workspaceName: "hot_graphv3",
        agentId: "wait-worker",
        botAgentId: "bot-main",
        taskTitle: "Waiting Worker",
        provider: "claude/opus-4-6",
      });

      await monitor.pollNow();
      assert.equal(cards.length, 0, "waiting status must NOT prematurely report completed");
      assert.equal(sentPrompts.length, 0);
      assert.equal(monitor.listTracked()[0]?.lastStatus, "running");

      nowMs += 30_000;
      remoteState.status = "idle";
      remoteState.requiresAttention = true;
      remoteState.attentionReason = "finished";
      remoteState.updatedAt = "2026-12-14T03:00:35Z";
      remoteState.recentMessages = [
        { type: "assistant_message", text: "Background evaluation finished: 98.4% accuracy." },
      ];
      await monitor.pollNow();
      assert.equal(cards.length, 1);
      assert.equal(cards[0]?.status, "completed");
      assert.equal(sentPrompts.length, 1);
      assert.match(sentPrompts[0]!.prompt, /98\.4% accuracy/);
    } finally {
      bridgeAc.abort();
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("defers DispatchCards and auto-wakes while commander is busy and coalesces overlapping completions into one batch", async () => {
    let commanderStatus: "running" | "idle" = "running";
    const eventsOrder: string[] = [];
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const paseo = {
      agents: {
        ref: (agentId: string) => ({
          refresh: async () => ({
            agent: {
              id: agentId,
              status: commanderStatus,
              archivedAt: null,
            },
          }),
          send: async (prompt: string) => {
            eventsOrder.push(`send:${agentId}`);
            sentPrompts.push({ agentId, prompt });
          },
        }),
      },
    } as unknown as PaseoApi;

    const waker = new CommanderWaker({
      coalesceMs: 0,
      busyPollMs: 500,
      busyWaitTimeoutMs: 5_000,
    });
    const settings: PersonalBotSettings = { ...DEFAULT_PERSONAL_BOT_SETTINGS };

    try {
      const p1 = waker.wake(paseo, settings, {
        botAgentId: "bot-dir",
        workerAgentId: "worker-1",
        workspaceId: "wks_1",
        workspaceName: "director_artifact",
        taskTitle: "核查网页端权限管理现状",
        status: "completed",
        summary: "Worker 1 done",
        beforeSend: async () => {
          eventsOrder.push("card:worker-1");
        },
      });

      // Give microtasks time to enter the busy-wait state
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(eventsOrder.length, 0, "must NOT append card or send while commander is running");

      // Second worker finishes while commander is STILL running -> coalesced into the same batch
      const p2 = waker.wake(paseo, settings, {
        botAgentId: "bot-dir",
        workerAgentId: "worker-2",
        workspaceId: "wks_1",
        workspaceName: "director_artifact",
        taskTitle: "合并双分支至 main",
        status: "completed",
        summary: "Worker 2 done",
        beforeSend: async () => {
          eventsOrder.push("card:worker-2");
        },
      });

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(eventsOrder.length, 0, "still waiting cleanly for commander turn to finish");

      // Commander finishes its active turn -> notifyCommanderIdle triggers immediate 0ms delivery
      commanderStatus = "idle";
      waker.notifyCommanderIdle("bot-dir");

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1, "sent");
      assert.equal(r2, "sent");
      assert.deepEqual(eventsOrder, ["card:worker-1", "card:worker-2", "send:bot-dir"]);
      assert.equal(sentPrompts.length, 1, "both completions coalesced into 1 batched wake");
      assert.match(sentPrompts[0]!.prompt, /Batched Auto-Report \(2\)/);
      assert.match(sentPrompts[0]!.prompt, /worker-1/);
      assert.match(sentPrompts[0]!.prompt, /worker-2/);
    } finally {
      waker.dispose();
    }
  });
});
