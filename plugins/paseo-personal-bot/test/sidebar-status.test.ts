import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TimelineEntryLike } from "../shared/activity-summary";
import {
  classifySidebarAgentStatus,
  countUnreadCommanderThreads,
  countUnreadPendingDecisions,
  extractPendingDecisionsFromTimeline,
  resolveSidebarOnlineHostIds,
} from "../shared/sidebar-status";

function userEntry(seq: number, text: string, timestamp: string): TimelineEntryLike {
  return {
    seqStart: seq,
    timestamp,
    item: { type: "user_message", text },
  };
}

function assistantEntry(seq: number, text: string, timestamp: string): TimelineEntryLike {
  return {
    seqStart: seq,
    timestamp,
    item: { type: "assistant_message", text },
  };
}

describe("Sidebar Status Helpers", () => {
  it("excludes connecting/offline bot host so connecting -> online reliably triggers resubscription", () => {
    const connecting = resolveSidebarOnlineHostIds("srv_dev", [
      { serverId: "srv_mac", status: "online" },
      { serverId: "srv_dev", status: "connecting" },
    ]);
    assert.deepEqual(connecting, ["srv_mac"]);

    const online = resolveSidebarOnlineHostIds("srv_dev", [
      { serverId: "srv_mac", status: "online" },
      { serverId: "srv_dev", status: "online" },
    ]);
    assert.deepEqual(online, ["srv_dev", "srv_mac"]);
    assert.notEqual(connecting.join("|"), online.join("|"));

    // Mobile fallback when useHosts() has not populated yet
    assert.deepEqual(resolveSidebarOnlineHostIds("srv_dev", []), ["srv_dev"]);
  });

  it("classifies waiting, running, initializing, failed, and permission statuses accurately", () => {
    assert.equal(classifySidebarAgentStatus({ status: "running" }), "running");
    assert.equal(classifySidebarAgentStatus({ status: "initializing" }), "running");
    assert.equal(classifySidebarAgentStatus({ status: "waiting" }), "running");
    assert.equal(classifySidebarAgentStatus({ status: "error" }), "failed");
    assert.equal(classifySidebarAgentStatus({ status: "failed" }), "failed");
    assert.equal(classifySidebarAgentStatus({ status: "idle" }), "idle");
    assert.equal(classifySidebarAgentStatus({ status: "closed" }), "idle");
    assert.equal(
      classifySidebarAgentStatus({ status: "running", pendingPermissions: [{ id: "p1" }] }),
      "needs_input",
    );
    assert.equal(
      classifySidebarAgentStatus({
        status: "idle",
        requiresAttention: true,
        attentionReason: "permission",
      }),
      "needs_input",
    );
    assert.equal(
      classifySidebarAgentStatus({
        status: "idle",
        requiresAttention: true,
        attentionReason: "finished",
      }),
      "idle",
    );
  });

  it("extracts unanswered decision prompts after the latest real user message while ignoring resolved rules and archive sweeps", () => {
    const entries: TimelineEntryLike[] = [
      assistantEntry(
        10,
        "旧的方案讨论：方案 A 还是方案 B，需要你拍板。",
        "2026-12-17T08:00:00.000Z",
      ),
      userEntry(11, "选方案 A，继续推进", "2026-12-17T08:05:00.000Z"),
      userEntry(
        12,
        "[Worker Event · Auto-Report] [COMPLETED] 跑完对比评估",
        "2026-12-17T09:00:00.000Z",
      ),
      assistantEntry(
        13,
        "评估完成，现在有两种策略：\n方案 A：先灰度\n方案 B：直接全量\n需要你拍板下一步。",
        "2026-12-17T09:01:00.000Z",
      ),
      userEntry(
        14,
        "[Proactive Chief-of-Staff Heartbeat · Autonomous Archive Review]\nCompleted Vesper-dispatched workers awaiting archive review (age >= 6h)",
        "2026-12-17T09:30:00.000Z",
      ),
      assistantEntry(
        15,
        "已自动归档 2 个过期 Worker，请确认是否继续。",
        "2026-12-17T09:31:00.000Z",
      ),
      userEntry(
        16,
        "[Worker Event · Auto-Report] [COMPLETED] 后台日志清理完成",
        "2026-12-17T09:40:00.000Z",
      ),
      assistantEntry(
        17,
        "后台日志清理已完成。\n\n无需回复。",
        "2026-12-17T09:41:00.000Z",
      ),
    ];

    const pending = extractPendingDecisionsFromTimeline({
      threadAgentId: "cmd-1",
      entries,
      resolvedDecisionRules: [],
    });
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.canonicalKey, "cmd-1:a-13");
    assert.equal(pending[0]?.threadAgentId, "cmd-1");

    // Once resolved by server rule (resolveAllPrior after 09:01), pending becomes empty
    const afterResolved = extractPendingDecisionsFromTimeline({
      threadAgentId: "cmd-1",
      entries,
      resolvedDecisionRules: [
        {
          threadAgentId: "cmd-1",
          resolvedAtMs: Date.parse("2026-12-17T09:05:00.000Z"),
          resolveAllPrior: true,
        },
      ],
    });
    assert.equal(afterResolved.length, 0);

    // Once user replies, earlier pending decision is cleared
    const afterUserReply = extractPendingDecisionsFromTimeline({
      threadAgentId: "cmd-1",
      entries: [
        ...entries,
        userEntry(18, "先走方案 A 灰度吧", "2026-12-17T09:50:00.000Z"),
      ],
      resolvedDecisionRules: [],
    });
    assert.equal(afterUserReply.length, 0);
  });

  it("reconciles pending decisions against local decisionReadMap and live BotChatView keys", () => {
    const pending = [
      { canonicalKey: "cmd-1:a-13", threadAgentId: "cmd-1", timestampMs: 1000 },
      { canonicalKey: "cmd-2:a-20", threadAgentId: "cmd-2", timestampMs: 2000 },
    ];
    assert.equal(
      countUnreadPendingDecisions({
        pendingDecisions: pending,
        decisionReadMap: {},
      }),
      2,
    );
    assert.equal(
      countUnreadPendingDecisions({
        pendingDecisions: pending,
        decisionReadMap: { "cmd-1:a-13": Date.now() },
      }),
      1,
    );
    // Negative timestamp means user explicitly toggled it back to unread
    assert.equal(
      countUnreadPendingDecisions({
        pendingDecisions: pending,
        decisionReadMap: { "cmd-1:a-13": -Date.now(), "cmd-2:a-20": Date.now() },
      }),
      1,
    );
    // Live unread keys from mounted BotChatView merge without double-counting
    assert.equal(
      countUnreadPendingDecisions({
        pendingDecisions: pending,
        decisionReadMap: { "cmd-2:a-20": Date.now() },
        liveUnreadKeys: ["cmd-1:a-13", "cmd-3:a-30"],
      }),
      2,
    );
  });

  it("counts unread commander threads strictly when lastMessageAt exceeds persisted read watermark", () => {
    const baseMs = Date.parse("2026-12-17T10:00:00.000Z");
    const threads = [
      {
        agentId: "t-read",
        hasMessages: true,
        lastMessageAt: "2026-12-17T10:00:00.000Z",
        updatedAt: "2026-12-17T10:00:00.000Z",
      },
      {
        agentId: "t-unread",
        hasMessages: true,
        lastMessageAt: "2026-12-17T10:05:00.000Z",
        updatedAt: "2026-12-17T10:05:00.000Z",
      },
      {
        agentId: "t-cold",
        hasMessages: true,
        lastMessageAt: "2026-12-17T10:05:00.000Z",
        updatedAt: "2026-12-17T10:05:00.000Z",
      },
      {
        agentId: "t-empty",
        hasMessages: false,
        lastMessageAt: null,
        updatedAt: "2026-12-17T10:05:00.000Z",
      },
    ];

    const count = countUnreadCommanderThreads(threads, {
      "t-read": baseMs,
      "t-unread": baseMs,
      "t-empty": baseMs,
      // t-cold intentionally absent (cold launch)
    });
    assert.equal(count, 1);
  });
});
