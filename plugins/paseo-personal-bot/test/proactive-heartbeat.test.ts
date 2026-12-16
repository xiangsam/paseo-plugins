import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  BOT_DISPATCHED_BY_LABEL,
  BOT_ROLE_COMMANDER,
  BOT_ROLE_LABEL,
  DEFAULT_PERSONAL_BOT_SETTINGS,
} from "../shared/contracts";
import { parseSystemWakeBanner } from "../shared/markdown-parser";
import { archiveWorkspaceIfEmpty, validateAgentArchiveSafety } from "../server/bot-manager";
import {
  buildWorkerWakePrompt,
  CommanderWaker,
  formatWorkerWakeSnippet,
} from "../server/commander-wake";
import { MultiHostBridge } from "../server/host-bridge";
import { writeProjects } from "../server/memory-store";
import {
  parsePendingDecisionsFromProjects,
  ProactiveHeartbeat,
  type HeartbeatHubSnapshot,
} from "../server/proactive-heartbeat";
import { RemoteWorkerMonitor } from "../server/worker-monitor";

type PaseoApi = PluginHandlerContext["paseo"];

describe("ProactiveHeartbeat (1h-idle decision nudges & autonomous error triage)", () => {
  it("parses top-level Needs Your Call bullets while ignoring placeholders and sub-bullets", () => {
    const md = [
      "# Active Projects",
      "",
      "## Needs Your Call",
      "- **trpc_rapid_ocr v0.1.1**: ready for rollout -> [ocr](paseo://agent/srv_dev/a1)",
      "  - sub-detail ignored",
      "- **easygraph**: confirm batch resume -> [eg](paseo://agent/srv_dev/a2)",
      "",
      "## Active Projects",
      "- unrelated bullet",
    ].join("\n");

    const items = parsePendingDecisionsFromProjects(md);
    assert.equal(items.length, 2);
    assert.match(items[0]!.text, /trpc_rapid_ocr/);
    assert.match(items[1]!.text, /easygraph/);

    const emptyMd = "# Active Projects\n\n## Needs Your Call\n- (None right now)\n";
    assert.equal(parsePendingDecisionsFromProjects(emptyMd).length, 0);
  });

  it("nudges unresolved Needs Your Call items only after 1 hour idle and respects cooldown + max cap", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-hb-decision-"));
    const statePath = path.join(tmpDir, "heartbeat-state.json");
    let nowMs = Date.parse("2026-12-08T08:00:00Z");
    const wakes: string[] = [];
    const bridge = new MultiHostBridge();
    const mockPaseo = {} as PaseoApi;

    try {
      await writeProjects(
        [
          "# Active Projects",
          "",
          "## Needs Your Call",
          "- **trpc_rapid_ocr v0.1.1**: approve stage 1 rollout",
          "",
        ].join("\n"),
        { baseDir: tmpDir, skipSnapshot: true },
      );

      let botUpdatedAtMs = nowMs;
      const hb = new ProactiveHeartbeat(
        async () => ({ ...DEFAULT_PERSONAL_BOT_SETTINGS }),
        bridge,
        {
          statePath,
          projectsBaseDir: tmpDir,
          checkIntervalMs: 0,
          idleThresholdMs: 60 * 60 * 1000,
          remindCooldownMs: 4 * 60 * 60 * 1000,
          maxRemindersPerItem: 2,
          now: () => nowMs,
          readHub: async (): Promise<HeartbeatHubSnapshot> => ({
            bot: { agentId: "bot-main", status: "idle" },
            botUpdatedAtMs,
            workspaces: [],
          }),
          sendWakePrompt: async (_p, _s, _botId, prompt) => {
            wakes.push(prompt);
          },
        },
      );
      hb.attachPaseo(mockPaseo);

      // Tick 1 at t=0: first observation records firstSeenAt -> 0 wakes
      const r1 = await hb.tick();
      assert.equal(r1.triggered, false);
      assert.equal(wakes.length, 0);

      // Tick 2 at t=30m: still under 1h idle -> 0 wakes
      nowMs += 30 * 60 * 1000;
      const r2 = await hb.tick();
      assert.equal(r2.triggered, false);
      assert.equal(wakes.length, 0);

      // Tick 3 at t=65m, but user chatted with Bot 10m ago -> do NOT interrupt active chat
      nowMs += 35 * 60 * 1000;
      botUpdatedAtMs = nowMs - 10 * 60 * 1000;
      const r3 = await hb.tick();
      assert.equal(r3.triggered, false);
      assert.equal(wakes.length, 0);

      // Tick 4 at t=130m (both item & Bot idle >= 1h) -> triggers 1 gentle reminder!
      nowMs += 65 * 60 * 1000;
      const r4 = await hb.tick();
      assert.equal(r4.triggered, true);
      assert.equal(r4.reason, "stale_decisions");
      assert.equal(wakes.length, 1);
      assert.match(wakes[0]!, /trpc_rapid_ocr v0\.1\.1/);
      assert.match(wakes[0]!, /Tiered Autonomy/);

      // Tick 5 at t=140m (within 4h cooldown) -> silent
      nowMs += 10 * 60 * 1000;
      const r5 = await hb.tick();
      assert.equal(r5.triggered, false);
      assert.equal(wakes.length, 1);

      // Tick 6 after 4h cooldown -> 2nd reminder, then capped (never nags a 3rd time)
      nowMs += 4 * 60 * 60 * 1000;
      const r6 = await hb.tick();
      assert.equal(r6.triggered, true);
      assert.equal(wakes.length, 2);

      nowMs += 5 * 60 * 60 * 1000;
      const r7 = await hb.tick();
      assert.equal(r7.triggered, false);
      assert.equal(wakes.length, 2);

      hb.dispose();
    } finally {
      bridge.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("autonomously triages uninvestigated failed/error Vesper-managed workers once per error timestamp and ignores unmanaged sessions", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-hb-error-"));
    const statePath = path.join(tmpDir, "heartbeat-state.json");
    let nowMs = Date.parse("2026-12-08T08:00:00Z");
    const wakes: string[] = [];
    const bridge = new MultiHostBridge();
    const mockPaseo = {} as PaseoApi;

    try {
      await writeProjects("# Active Projects\n\n## Needs Your Call\n- (None)\n", {
        baseDir: tmpDir,
        skipSnapshot: true,
      });

      const hb = new ProactiveHeartbeat(
        async () => ({ ...DEFAULT_PERSONAL_BOT_SETTINGS }),
        bridge,
        {
          statePath,
          projectsBaseDir: tmpDir,
          checkIntervalMs: 0,
          now: () => nowMs,
          readHub: async (): Promise<HeartbeatHubSnapshot> => ({
            bot: { agentId: "bot-main", status: "idle" },
            botUpdatedAtMs: nowMs - 5 * 60 * 1000,
            workspaces: [
              {
                hostId: "srv_dev",
                hostLabel: "VM-8-247-tencentos",
                id: "wks_sft",
                projectId: "prj_sft",
                projectName: "sft",
                title: "sft",
                directory: "/cfs/event_relation",
                status: "active",
                agentCount: 1,
                runningCount: 0,
                attentionCount: 0,
                primaryAgentId: "c1e526d4-62ca-43f4-8982-f56ca46a81b2",
                lastActivityAt: "2026-12-08T07:55:00Z",
                isStale: false,
                agents: [
                  {
                    agentId: "c1e526d4-62ca-43f4-8982-f56ca46a81b2",
                    title: "事件关系模型",
                    provider: "claude/gemini-4-neon",
                    status: "failed",
                    updatedAt: "2026-12-08T07:55:00Z",
                    isDispatched: true,
                    isStale: false,
                  },
                  {
                    agentId: "unmanaged-user-err-001",
                    title: "用户自己聊天的报错会话",
                    provider: "claude/opus-5.5",
                    status: "failed",
                    updatedAt: "2026-12-08T07:56:00Z",
                    isDispatched: false,
                    isStale: false,
                  },
                ],
              },
            ],
          }),
          sendWakePrompt: async (_p, _s, _botId, prompt) => {
            wakes.push(prompt);
          },
        },
      );
      hb.attachPaseo(mockPaseo);

      // First tick detects ONLY the Vesper-managed failed worker and ignores the unmanaged user session
      const r1 = await hb.tick();
      assert.equal(r1.triggered, true);
      assert.equal(r1.reason, "failed_workers");
      assert.equal(r1.failedWorkers.length, 1);
      assert.equal(r1.failedWorkers[0]!.agentId, "c1e526d4-62ca-43f4-8982-f56ca46a81b2");
      assert.equal(wakes.length, 1);
      assert.match(wakes[0]!, /c1e526d4/);
      assert.doesNotMatch(wakes[0]!, /unmanaged-user-err-001/);

      // Second tick with same error timestamp does NOT re-wake
      nowMs += 15 * 60 * 1000;
      const r2 = await hb.tick();
      assert.equal(r2.triggered, false);
      assert.equal(wakes.length, 1);

      hb.dispose();
    } finally {
      bridge.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps decision keys stable across PROJECTS.md body rewording and defaults to 1 reminder per item", async () => {
    const v1 = [
      "## Needs Your Call",
      "- **anime_director · 主目录 `main` 脏文件清理与同步**（[排查 · 790a3dda](paseo://agent/srv_U6vc/790a3dda)）：落后 `origin/main` 347 提交。",
    ].join("\n");
    const v2 = [
      "## Needs Your Call",
      "- **anime_director · 主目录 `main` 脏文件清理与同步**（[排查 · 790a3dda](paseo://agent/srv_U6vc/790a3dda)）：停留在 `6a92fdde`（落后 `origin/main` 351 提交），待拍板 Option A/B。",
    ].join("\n");

    const parsed1 = parsePendingDecisionsFromProjects(v1);
    const parsed2 = parsePendingDecisionsFromProjects(v2);
    assert.equal(parsed1.length, 1);
    assert.equal(parsed2.length, 1);
    assert.equal(parsed1[0]!.key, parsed2[0]!.key);

    // Heartbeat banner preview strips raw Markdown and paseo:// URLs cleanly
    const banner = parseSystemWakeBanner(
      [
        "[Proactive Chief-of-Staff Heartbeat · Tiered Autonomy]",
        "",
        "Open items under PROJECTS.md -> Needs Your Call (idle >= 60 min):",
        "- **anime_director · 主目录 `main` 脏文件清理与同步**（[排查 · 790a3dda](paseo://agent/srv_U6vc/790a3dda)）：待拍板",
        "- **hot_graphv3 · Step 2 启动拍板**：待确认",
      ].join("\n"),
    );
    assert.ok(banner);
    assert.equal(banner.kind, "heartbeat");
    assert.ok(!banner.summary.includes("**"));
    assert.ok(!banner.summary.includes("paseo://"));
    assert.match(banner.summary, /\(\+1\)$/);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-hb-once-"));
    const statePath = path.join(tmpDir, "heartbeat-state.json");
    let nowMs = Date.parse("2026-12-10T00:00:00Z");
    const wakes: string[] = [];
    const bridge = new MultiHostBridge();
    const mockPaseo = {} as PaseoApi;

    try {
      await writeProjects(v1, { baseDir: tmpDir, skipSnapshot: true });
      const hb = new ProactiveHeartbeat(
        async () => ({ ...DEFAULT_PERSONAL_BOT_SETTINGS }),
        bridge,
        {
          statePath,
          projectsBaseDir: tmpDir,
          checkIntervalMs: 0,
          now: () => nowMs,
          readHub: async (): Promise<HeartbeatHubSnapshot> => ({
            bot: { agentId: "bot-main", status: "idle" },
            botUpdatedAtMs: Date.parse("2026-12-09T20:00:00Z"),
            workspaces: [],
          }),
          sendWakePrompt: async (_p, _s, _botId, prompt) => {
            wakes.push(prompt);
          },
        },
      );
      hb.attachPaseo(mockPaseo);

      await hb.tick(); // records firstSeenAt
      nowMs += 65 * 60 * 1000;
      const r1 = await hb.tick(); // 1st reminder fires
      assert.equal(r1.triggered, true);
      assert.equal(wakes.length, 1);

      // Routine rewords PROJECTS.md body; 6 hours later -> must NOT remind a 2nd time!
      await writeProjects(v2, { baseDir: tmpDir, skipSnapshot: true });
      nowMs += 6 * 60 * 60 * 1000;
      const r2 = await hb.tick();
      assert.equal(r2.triggered, false);
      assert.equal(wakes.length, 1);

      hb.dispose();
    } finally {
      bridge.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("queues delayed autonomous archive review only for un-taken-over completed Vesper workers past grace period and dedupes kept sessions", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-hb-archive-"));
    const statePath = path.join(tmpDir, "heartbeat-state.json");
    const storagePath = path.join(tmpDir, "tracked-workers.json");
    let nowMs = Date.parse("2026-12-15T10:00:00Z");
    const wakes: Array<{ botAgentId: string; prompt: string }> = [];
    const bridge = new MultiHostBridge();
    const waker = new CommanderWaker();
    const mockPaseo = {} as PaseoApi;
    const mockNotif = { send: async () => undefined } as unknown as Parameters<
      typeof RemoteWorkerMonitor extends new (...args: infer A) => unknown ? never : never
    >;
    void mockNotif;

    const monitor = new RemoteWorkerMonitor(
      async () => ({ ...DEFAULT_PERSONAL_BOT_SETTINGS }),
      bridge,
      { send: async () => undefined } as never,
      waker,
      {
        storagePath,
        pollIntervalMs: 0,
        ambientReconcileIntervalMs: 0,
        now: () => nowMs,
      },
    );

    try {
      await monitor.ensureReady();
      // Worker A: dispatched by Vesper, reported cleanly at 07:30 (> 2h ago) -> ELIGIBLE
      monitor.markHandedOff("srv_dev", "ag-ready", { promptPrefix: "Check logs" });
      monitor.markWorkerReported("srv_dev", "ag-ready", {
        reportedAt: Date.parse("2026-12-15T07:30:00Z"),
        workerUpdatedAt: "2026-12-15T07:29:00Z",
      });

      // Worker B: dispatched by Vesper, reported cleanly at 09:15 (< 2h grace) -> NOT YET
      monitor.markHandedOff("srv_dev", "ag-too-fresh", { promptPrefix: "Quick check" });
      monitor.markWorkerReported("srv_dev", "ag-too-fresh", {
        reportedAt: Date.parse("2026-12-15T09:15:00Z"),
        workerUpdatedAt: "2026-12-15T09:14:00Z",
      });

      // Worker C: dispatched by Vesper, then taken over by user -> NEVER ELIGIBLE
      monitor.markHandedOff("srv_dev", "ag-taken-over", { promptPrefix: "Refactor" });
      monitor.releaseSession("srv_dev", "ag-taken-over");

      let autoArchiveEnabled = true;
      let workerAUpdatedAt = "2026-12-15T07:29:00Z";

      const hb = new ProactiveHeartbeat(
        async () => ({
          ...DEFAULT_PERSONAL_BOT_SETTINGS,
          autoArchiveCompletedWorkers: autoArchiveEnabled,
          autoArchiveDelayHours: 2,
        }),
        bridge,
        {
          statePath,
          projectsBaseDir: tmpDir,
          checkIntervalMs: 0,
          now: () => nowMs,
          resolveProjectBotAgentId: async (_p, _s, projectName) =>
            projectName === "hot_graphv3" ? "bot-hot-graph" : null,
          checkArchiveCandidate: ({
            hostId,
            agentId,
            isDispatched,
            status,
            updatedAt,
            lastUserMessageAt,
            delayMs,
            nowMs: currentNow,
          }) =>
            monitor.getAutoArchiveEligibility(
              hostId,
              agentId,
              { isDispatched, status, updatedAt, lastUserMessageAt },
              delayMs,
              currentNow,
            ),
          readHub: async (): Promise<HeartbeatHubSnapshot> => ({
            bot: { agentId: "bot-inbox", status: "idle" },
            botUpdatedAtMs: Date.parse("2026-12-15T06:00:00Z"),
            workspaces: [
              {
                hostId: "srv_dev",
                hostLabel: "dev",
                id: "wks_hot",
                projectId: "prj_hot",
                projectName: "hot_graphv3",
                title: "hot_graphv3",
                directory: "/repo/hot_graphv3",
                status: "done",
                agentCount: 4,
                runningCount: 0,
                attentionCount: 0,
                primaryAgentId: "ag-ready",
                lastActivityAt: workerAUpdatedAt,
                isStale: false,
                agents: [
                  {
                    agentId: "ag-ready",
                    title: "Log Check",
                    provider: "pi",
                    status: "idle",
                    updatedAt: workerAUpdatedAt,
                    isDispatched: true,
                    isStale: false,
                  },
                  {
                    agentId: "ag-too-fresh",
                    title: "Fresh Check",
                    provider: "pi",
                    status: "idle",
                    updatedAt: "2026-12-15T09:14:00Z",
                    isDispatched: true,
                    isStale: false,
                  },
                  {
                    agentId: "ag-taken-over",
                    title: "Taken Over",
                    provider: "claude",
                    status: "idle",
                    updatedAt: "2026-12-15T05:00:00Z",
                    isDispatched: true,
                    isStale: false,
                  },
                  {
                    agentId: "ag-manual",
                    title: "Human Manual Tab",
                    provider: "claude",
                    status: "idle",
                    updatedAt: "2026-12-15T04:00:00Z",
                    isDispatched: false,
                    isStale: false,
                  },
                ],
              },
            ],
          }),
          sendWakePrompt: async (_p, _s, botId, prompt) => {
            wakes.push({ botAgentId: botId, prompt });
          },
        },
      );
      hb.attachPaseo(mockPaseo);

      // Tick 1: only ag-ready is eligible; routed to #hot_graphv3 thread with detail-preservation instructions
      const r1 = await hb.tick();
      assert.equal(r1.triggered, true);
      assert.equal(r1.reason, "archive_review");
      assert.deepEqual(
        r1.archiveCandidates.map((c) => c.agentId),
        ["ag-ready"],
      );
      assert.equal(wakes.length, 1);
      assert.equal(wakes[0]!.botAgentId, "bot-hot-graph");
      assert.match(wakes[0]!.prompt, /personal_bot_inspect_worker/);
      assert.match(wakes[0]!.prompt, /Detail-Loss & Rich-Report Check/);
      assert.match(wakes[0]!.prompt, /autonomous: true/);

      // Tick 2: Vesper decided to KEEP ag-ready (unchanged updatedAt) -> must NOT re-wake!
      nowMs += 30 * 60 * 1000;
      const r2 = await hb.tick();
      assert.equal(r2.triggered, false);
      assert.equal(wakes.length, 1);

      // Tick 3: disable autoArchiveCompletedWorkers even after ag-too-fresh passes 2h -> stays silent
      autoArchiveEnabled = false;
      nowMs += 2 * 60 * 60 * 1000;
      const r3 = await hb.tick();
      assert.equal(r3.triggered, false);
      assert.equal(wakes.length, 1);

      // Tick 4: re-enable -> ag-too-fresh is now past 2h and gets reviewed once
      autoArchiveEnabled = true;
      const r4 = await hb.tick();
      assert.equal(r4.triggered, true);
      assert.deepEqual(
        r4.archiveCandidates.map((c) => c.agentId),
        ["ag-too-fresh"],
      );

      hb.dispose();
    } finally {
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces hard server-side archive safety guards and preserves head+tail details on long worker replies", () => {
    // 1. Commander session can NEVER be archived via archive_agent (even with force=true)
    const cmdGuard = validateAgentArchiveSafety(
      {
        status: "idle",
        labels: { [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER },
      },
      { force: true },
    );
    assert.equal(cmdGuard.allowed, false);

    // 2. Running / waiting / permission-blocked sessions are blocked by default & in autonomous mode
    assert.equal(
      validateAgentArchiveSafety(
        { status: "running", labels: { [BOT_DISPATCHED_BY_LABEL]: "bot-1" } },
        { autonomous: true },
      ).allowed,
      false,
    );
    assert.equal(
      validateAgentArchiveSafety(
        { status: "waiting", labels: { [BOT_DISPATCHED_BY_LABEL]: "bot-1" } },
        { autonomous: false },
      ).allowed,
      false,
    );
    assert.equal(
      validateAgentArchiveSafety(
        {
          status: "idle",
          pendingPermissions: [{ id: "p1" }],
          labels: { [BOT_DISPATCHED_BY_LABEL]: "bot-1" },
        },
        { autonomous: true },
      ).allowed,
      false,
    );

    // 3. Autonomous mode blocks non-dispatched manual sessions and errored sessions
    assert.equal(
      validateAgentArchiveSafety({ status: "idle", labels: {} }, { autonomous: true }).allowed,
      false,
    );
    assert.equal(
      validateAgentArchiveSafety(
        { status: "error", labels: { [BOT_DISPATCHED_BY_LABEL]: "bot-1" } },
        { autonomous: true },
      ).allowed,
      false,
    );

    // 4. Clean idle Vesper-dispatched worker is allowed in autonomous mode
    assert.equal(
      validateAgentArchiveSafety(
        { status: "idle", labels: { [BOT_DISPATCHED_BY_LABEL]: "bot-1" } },
        { autonomous: true },
      ).allowed,
      true,
    );

    // 5. Long worker replies preserve both head and tail with explicit truncation notice in wake prompt
    const longPlan =
      "HEAD_ARCHITECTURE_SECTION: " +
      "details ".repeat(400) +
      "TAIL_RECOMMENDATION_AND_RISKS: Option A vs Option B";
    const excerpt = formatWorkerWakeSnippet(longPlan, 1200);
    assert.equal(excerpt.truncated, true);
    assert.equal(excerpt.totalChars, longPlan.length);
    assert.match(excerpt.snippet!, /HEAD_ARCHITECTURE_SECTION/);
    assert.match(excerpt.snippet!, /TAIL_RECOMMENDATION_AND_RISKS/);
    assert.match(excerpt.snippet!, /omitted \d+ chars of/);

    const wakePrompt = buildWorkerWakePrompt(
      {
        botAgentId: "bot-1",
        workerAgentId: "ag-1",
        workspaceId: "wks-1",
        workspaceName: "hot_graphv3",
        taskTitle: "Design Review",
        status: "completed",
        riskLevel: "medium",
        summary: excerpt.snippet,
        fullOutputChars: excerpt.totalChars,
        outputTruncated: excerpt.truncated,
      },
      "balanced",
    );
    assert.match(wakePrompt, /personal_bot_inspect_worker/);
    assert.match(wakePrompt, /Detail Fidelity/);
  });

  it("treats hibernated closed worker sessions as eligible for autonomous archive and cascades empty workspaces", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-cascade-"));
    try {
      const bridge = new MultiHostBridge();
      const waker = new CommanderWaker({ coalesceMs: 10 });
      const monitor = new RemoteWorkerMonitor(
        async () => DEFAULT_PERSONAL_BOT_SETTINGS,
        bridge,
        { send: async () => undefined } as unknown as ConstructorParameters<
          typeof RemoteWorkerMonitor
        >[2],
        waker,
        { storagePath: path.join(tmpDir, "tracked.json") },
      );

      const nowMs = Date.parse("2026-12-15T12:00:00.000Z");
      const oldIso = "2026-12-15T06:00:00.000Z";
      const closedEligibility = monitor.getAutoArchiveEligibility(
        "srv_dev",
        "ag_closed",
        { isDispatched: true, status: "closed", updatedAt: oldIso },
        2 * 60 * 60 * 1000,
        nowMs,
      );
      assert.equal(closedEligibility.eligible, true);
      assert.equal(
        validateAgentArchiveSafety(
          { status: "closed", labels: { [BOT_DISPATCHED_BY_LABEL]: "bot-1" } },
          { autonomous: true },
        ).allowed,
        true,
      );

      // 1. Cascades to archive workspace when last visible agent is archived
      const archivedWorkspaces: string[] = [];
      const mockApiEmpty = {
        workspaces: {
          list: async () => ({
            entries: [
              { id: "wks_done", background: false, archivingAt: null },
              { id: "wks_bg", background: true, archivingAt: null },
            ],
          }),
          archive: async (id: string) => {
            archivedWorkspaces.push(id);
            return { archivedAt: "2026-12-15T12:00:00.000Z" };
          },
        },
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "ag_last",
                  workspaceId: "wks_done",
                  status: "closed",
                  archivedAt: null,
                  background: false,
                  labels: {},
                },
              },
            ],
          }),
        },
      } as unknown as Pick<PaseoApi, "agents" | "workspaces">;

      const emptyRes = await archiveWorkspaceIfEmpty(mockApiEmpty, "wks_done", "ag_last");
      assert.equal(emptyRes.archived, true);
      assert.deepEqual(archivedWorkspaces, ["wks_done"]);

      // Never archives background workspace
      const bgRes = await archiveWorkspaceIfEmpty(mockApiEmpty, "wks_bg", "ag_last");
      assert.equal(bgRes.archived, false);

      // 2. Does NOT archive workspace when another visible agent remains
      const archivedWithSibling: string[] = [];
      const mockApiSibling = {
        workspaces: {
          list: async () => ({
            entries: [{ id: "wks_shared", background: false, archivingAt: null }],
          }),
          archive: async (id: string) => {
            archivedWithSibling.push(id);
            return { archivedAt: "2026-12-15T12:00:00.000Z" };
          },
        },
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "ag_1",
                  workspaceId: "wks_shared",
                  status: "closed",
                  archivedAt: null,
                  background: false,
                  labels: {},
                },
              },
              {
                agent: {
                  id: "ag_2",
                  workspaceId: "wks_shared",
                  status: "idle",
                  archivedAt: null,
                  background: false,
                  labels: {},
                },
              },
            ],
          }),
        },
      } as unknown as Pick<PaseoApi, "agents" | "workspaces">;

      const siblingRes = await archiveWorkspaceIfEmpty(mockApiSibling, "wks_shared", "ag_1");
      assert.equal(siblingRes.archived, false);
      assert.deepEqual(archivedWithSibling, []);

      // 3. Does NOT archive workspace when a background helper is still running
      const archivedWithBgRunning: string[] = [];
      const mockApiBgRunning = {
        workspaces: {
          list: async () => ({
            entries: [{ id: "wks_busy_helper", background: false, archivingAt: null }],
          }),
          archive: async (id: string) => {
            archivedWithBgRunning.push(id);
            return { archivedAt: "2026-12-15T12:00:00.000Z" };
          },
        },
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "ag_helper",
                  workspaceId: "wks_busy_helper",
                  status: "running",
                  archivedAt: null,
                  background: true,
                  labels: {},
                },
              },
            ],
          }),
        },
      } as unknown as Pick<PaseoApi, "agents" | "workspaces">;

      const helperRes = await archiveWorkspaceIfEmpty(mockApiBgRunning, "wks_busy_helper", "ag_1");
      assert.equal(helperRes.archived, false);
      assert.deepEqual(archivedWithBgRunning, []);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("routes archive-only sweeps to silent background Housekeeper and tags archive-only wake banners", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-hk-route-"));
    try {
      const bridge = new MultiHostBridge();
      const sent: Array<{ targetId: string; prompt: string }> = [];
      const nowMs = Date.parse("2026-12-15T13:30:00.000Z");

      const hb = new ProactiveHeartbeat(
        async () => ({ ...DEFAULT_PERSONAL_BOT_SETTINGS, autoArchiveCompletedWorkers: true }),
        bridge,
        {
          statePath: path.join(tmpDir, "hb.json"),
          projectsBaseDir: tmpDir,
          now: () => nowMs,
          readHub: async () => ({
            bot: { agentId: "bot-inbox", status: "running" },
            botUpdatedAtMs: nowMs,
            workspaces: [
              {
                hostId: "srv_dev",
                hostLabel: "dev",
                id: "wks_1",
                projectId: "proj_1",
                projectName: "director_artifact",
                title: "cleanup-task",
                directory: "/repo/director_artifact",
                status: "idle",
                agentCount: 1,
                runningCount: 0,
                attentionCount: 0,
                primaryAgentId: "ag_old",
                lastActivityAt: "2026-12-15T06:00:00.000Z",
                isStale: false,
                agents: [
                  {
                    agentId: "ag_old",
                    title: "Old one-off check",
                    provider: "pi/neon",
                    status: "idle",
                    updatedAt: "2026-12-15T06:00:00.000Z",
                    isDispatched: true,
                    isStale: false,
                  },
                ],
              },
            ],
          }),
          checkArchiveCandidate: () => ({ eligible: true, idleMinutes: 450 }),
          resolveArchiveAgentId: async () => "bot-housekeeper-silent",
          resolveProjectBotAgentId: async () => "bot-director-thread",
          sendWakePrompt: async (_p, _s, targetId, prompt) => {
            sent.push({ targetId, prompt });
          },
        },
      );

      hb.attachPaseo({} as PaseoApi);
      try {
        const res = await hb.tick();
        assert.equal(res.triggered, true);
        assert.equal(sent.length, 1);
        // Routed to silent Housekeeper even while Commander is running — never touches #director_artifact or Inbox!
        assert.equal(sent[0]!.targetId, "bot-housekeeper-silent");

        const parsedArchiveOnly = parseSystemWakeBanner(sent[0]!.prompt);
        assert.equal(parsedArchiveOnly?.kind, "heartbeat");
        assert.equal(parsedArchiveOnly?.isArchiveSweep, true);

        // Decision/error heartbeat prompts are NOT tagged as silent archive sweeps
        const decisionWake = parseSystemWakeBanner(
          "[Proactive Chief-of-Staff Heartbeat · Tiered Autonomy]\n\nOpen items under PROJECTS.md -> Needs Your Call (idle >= 60 min):\n- Approve rollout",
        );
        assert.equal(decisionWake?.kind, "heartbeat");
        assert.equal(decisionWake?.isArchiveSweep, undefined);
      } finally {
        hb.dispose();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("re-evaluates previously kept workers at Pass 2 (18h) and Pass 3 (+48h), supports legacy numeric state, and caps at 3 passes", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-hb-aging-"));
    try {
      const statePath = path.join(tmpDir, "heartbeat-state.json");
      const updatedAt = "2026-12-14T06:00:00Z";
      const sig = `srv_dev:ag-kept@${updatedAt}`;
      // Seed legacy numeric evaluatedArchives format (Pass 1 happened at Dec 15 12:00Z)
      const pass1At = Date.parse("2026-12-15T12:00:00Z");
      await fs.writeFile(
        statePath,
        JSON.stringify({
          decisions: {},
          investigatedErrors: {},
          evaluatedArchives: { [sig]: pass1At },
        }),
        "utf8",
      );

      let nowMs = pass1At + 10 * 60 * 60 * 1000; // +10h (< 18h)
      const sent: string[] = [];
      const bridge = new MultiHostBridge();
      const hb = new ProactiveHeartbeat(
        async () => ({
          ...DEFAULT_PERSONAL_BOT_SETTINGS,
          autoWakeCommander: true,
          autoArchiveCompletedWorkers: true,
          autoArchiveDelayHours: 6,
        }),
        bridge,
        {
          statePath,
          projectsBaseDir: tmpDir,
          checkIntervalMs: 0,
          now: () => nowMs,
          readHub: async () => ({
            bot: { agentId: "bot-general", status: "idle" },
            botUpdatedAtMs: nowMs,
            workspaces: [
              {
                id: "wks_da",
                hostId: "srv_dev",
                hostLabel: "dev",
                projectId: "proj_da",
                title: "director_artifact",
                projectName: "director_artifact",
                directory: "/workspace/director_artifact",
                status: "idle",
                agentCount: 1,
                runningCount: 0,
                attentionCount: 0,
                primaryAgentId: "ag-kept",
                lastActivityAt: updatedAt,
                isStale: true,
                agents: [
                  {
                    agentId: "ag-kept",
                    title: "Old Benchmark",
                    provider: "pi",
                    status: "idle",
                    updatedAt,
                    isDispatched: true,
                    isStale: true,
                  },
                ],
              },
            ],
          }),
          checkArchiveCandidate: () => ({
            eligible: true,
            idleMinutes: Math.round((nowMs - Date.parse(updatedAt)) / 60_000),
          }),
          resolveArchiveAgentId: async () => "bot-housekeeper",
          sendWakePrompt: async (_p, _s, _targetId, prompt) => {
            sent.push(prompt);
          },
        },
      );
      hb.attachPaseo({} as PaseoApi);

      try {
        // At +10h (< 18h): still within Pass 1 cooldown -> silent
        const r0 = await hb.tick();
        assert.equal(r0.triggered, false);

        // At +19h (>= 18h): Pass 2 aging re-review triggers with explicit Re-review #2 tag
        nowMs = pass1At + 19 * 60 * 60 * 1000;
        const r2 = await hb.tick();
        assert.equal(r2.triggered, true);
        assert.equal(r2.archiveCandidates[0]?.reviewPass, 2);
        assert.match(sent[0]!, /\[Re-review #2/);
        assert.match(sent[0]!, /Aging Re-Review Policy/);

        // 24h after Pass 2 (< 48h): silent
        nowMs += 24 * 60 * 60 * 1000;
        const r2Wait = await hb.tick();
        assert.equal(r2Wait.triggered, false);

        // +49h after Pass 2 (>= 48h): Pass 3 final aging re-review triggers
        nowMs += 25 * 60 * 60 * 1000;
        const r3 = await hb.tick();
        assert.equal(r3.triggered, true);
        assert.equal(r3.archiveCandidates[0]?.reviewPass, 3);
        assert.match(sent[1]!, /\[Re-review #3/);

        // Even 100h after Pass 3: capped at 3 reviews -> stays silent forever
        nowMs += 100 * 60 * 60 * 1000;
        const rCap = await hb.tick();
        assert.equal(rCap.triggered, false);
        assert.equal(sent.length, 2);
      } finally {
        hb.dispose();
        bridge.dispose();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
