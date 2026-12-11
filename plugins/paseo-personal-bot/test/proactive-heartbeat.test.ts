import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { DEFAULT_PERSONAL_BOT_SETTINGS } from "../shared/contracts";
import { parseSystemWakeBanner } from "../shared/markdown-parser";
import { MultiHostBridge } from "../server/host-bridge";
import { writeProjects } from "../server/memory-store";
import {
  parsePendingDecisionsFromProjects,
  ProactiveHeartbeat,
  type HeartbeatHubSnapshot,
} from "../server/proactive-heartbeat";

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
});
