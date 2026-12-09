import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PendingDispatchApproval } from "../shared/contracts";
import {
  DispatchApprovalManager,
  isUnattendedCommanderTurn,
} from "../server/dispatch-approval";

describe("DispatchApprovalManager & unattended turn classification", () => {
  it("pushes pending dispatches live to subscribers and resolves with user-modified provider & thinking level", async () => {
    const manager = new DispatchApprovalManager();
    const snapshots: PendingDispatchApproval[][] = [];
    const controller = new AbortController();

    const subDone = manager.addSubscriber((ev) => {
      snapshots.push(ev.items);
    }, controller.signal);

    try {
      // Initial empty snapshot pushed on subscribe
      assert.equal(snapshots.length, 1);
      assert.deepEqual(snapshots[0], []);

      const decisionPromise = manager.requestApproval({
        botAgentId: "bot-main",
        hostId: "srv_remote",
        hostLabel: "VM-8-247-tencentos",
        project: "hot_graphv3",
        workspaceName: "hot_graphv3",
        taskTitle: "Run full-graph memory benchmark",
        promptPreview: "Benchmark single lane memory under production CURRENT snapshot.",
        riskLevel: "medium",
        isolation: "worktree",
        branchName: "bench/full-graph",
        recommendedProvider: "pi/magpie/group/opus-5.5",
        recommendedThinkingOptionId: "medium",
      });

      assert.equal(manager.list("bot-main").length, 1);
      assert.equal(snapshots.length, 2);
      const pending = snapshots[1]![0]!;
      assert.equal(pending.recommendedProvider, "pi/magpie/group/opus-5.5");

      // User overrides harness+model to Claude Opus 4.6 with High thinking
      const res = manager.resolve({
        id: pending.id,
        approved: true,
        provider: "claude/opus-4-6",
        thinkingOptionId: "high",
      });
      assert.deepEqual(res, { ok: true });

      const decision = await decisionPromise;
      assert.deepEqual(decision, {
        approved: true,
        provider: "claude/opus-4-6",
        thinkingOptionId: "high",
      });

      assert.equal(manager.list("bot-main").length, 0);
      assert.deepEqual(snapshots[snapshots.length - 1], []);
    } finally {
      controller.abort();
      await subDone;
      manager.dispose();
    }
  });

  it("handles user cancellation and automatic cancelForBot when commander turn ends", async () => {
    const manager = new DispatchApprovalManager();
    try {
      const p1 = manager.requestApproval({
        botAgentId: "bot-main",
        hostId: "srv_local",
        hostLabel: "mac",
        taskTitle: "Cancel test",
        promptPreview: "Test cancel",
        riskLevel: "low",
        isolation: "directory",
        recommendedProvider: "claude/sonnet-4-6",
      });
      const id1 = manager.list("bot-main")[0]!.id;
      assert.deepEqual(manager.resolve({ id: id1, approved: false }), { ok: true });
      assert.deepEqual(await p1, { approved: false, reason: "Cancelled by user." });

      // Stale request cleared when commander turn aborts/ends
      const p2 = manager.requestApproval({
        botAgentId: "bot-main",
        hostId: "srv_local",
        hostLabel: "mac",
        taskTitle: "Abort test",
        promptPreview: "Test abort",
        riskLevel: "medium",
        isolation: "auto",
        recommendedProvider: "codex/gpt-5.4",
      });
      assert.equal(manager.list("bot-main").length, 1);
      manager.cancelForBot("bot-main");
      const d2 = await p2;
      assert.equal(d2.approved, false);
      assert.equal(manager.list("bot-main").length, 0);
    } finally {
      manager.dispose();
    }
  });

  it("bypasses approval only for unattended background turns (routine/heartbeat/auto-report)", () => {
    assert.equal(
      isUnattendedCommanderTurn("[Scheduled Routine: Morning Sweep]\nCheck stale workspaces"),
      true,
    );
    assert.equal(
      isUnattendedCommanderTurn("[Proactive Chief-of-Staff Heartbeat · Tiered Autonomy]\n- Triage"),
      true,
    );
    assert.equal(
      isUnattendedCommanderTurn("[Worker Event · Auto-Report] Task failed on dev"),
      true,
    );

    // User-initiated chat & explicit user handoff require interactive approval card
    assert.equal(isUnattendedCommanderTurn("帮我在 hot_graphv3 开一个新 worker 跑实测"), false);
    assert.equal(
      isUnattendedCommanderTurn("[Session Handed Off by User · Takeover] hot_graphv3"),
      false,
    );
    assert.equal(isUnattendedCommanderTurn(""), false);
    assert.equal(isUnattendedCommanderTurn(undefined), false);
  });
});
