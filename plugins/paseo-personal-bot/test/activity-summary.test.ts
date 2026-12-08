import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildChatFeedBlocks,
  extractToolInlinePreview,
  formatActivitySummaryLabel,
  summarizeActivitySteps,
  type ActivityStepItem,
} from "../shared/activity-summary";
import { PERSONAL_BOT_CARD_KIND } from "../shared/contracts";

describe("Native Paseo activity grouping & summary formatting", () => {
  it("classifies edits, commands, reads, searches, and other tools and formats zh/en labels", () => {
    const items: ActivityStepItem[] = [
      { kind: "reasoning", key: "r-1", text: "Checking hub-screen.tsx" },
      {
        kind: "tool_call",
        key: "t-1",
        name: "edit",
        status: "completed",
        detail: { type: "edit", filePath: "/repo/client/hub-screen.tsx" },
      },
      {
        kind: "tool_call",
        key: "t-2",
        name: "edit",
        status: "completed",
        detail: { type: "edit", filePath: "/repo/client/hub-screen.tsx" },
      },
      {
        kind: "tool_call",
        key: "t-3",
        name: "bash",
        status: "completed",
        detail: { type: "shell", command: "npm run build && npm test" },
      },
      {
        kind: "tool_call",
        key: "t-4",
        name: "mcp__paseo__personal_bot_message_worker",
        status: "completed",
        detail: { type: "unknown", input: { taskTitle: "hot_graphv3", message: "status?" } },
      },
    ];

    const counts = summarizeActivitySteps(items);
    assert.equal(counts.thoughtCount, 1);
    assert.equal(counts.editedFileCount, 1); // deduplicated by filePath
    assert.equal(counts.commandCount, 1);
    assert.equal(counts.otherToolCount, 1);
    assert.equal(counts.hasRunning, false);
    assert.equal(counts.hasError, false);

    assert.equal(
      formatActivitySummaryLabel(counts, "zh"),
      "编辑了 1 个文件，运行了 1 个命令，并使用了 1 个其他工具",
    );
    assert.equal(
      formatActivitySummaryLabel(counts, "en"),
      "Edited 1 file, ran 1 command, and used 1 other tool",
    );
  });

  it("uses clean standalone phrasing when only custom/other tools ran and extracts inline previews", () => {
    const counts = summarizeActivitySteps([
      { kind: "tool_call", key: "t-1", name: "codemode", status: "completed" },
      {
        kind: "tool_call",
        key: "t-2",
        name: "mcp__paseo__personal_bot_message_worker",
        status: "completed",
        detail: { type: "unknown", input: { message: "Check Phase 5 progress" } },
      },
    ]);
    assert.equal(formatActivitySummaryLabel(counts, "zh"), "使用了 2 个工具");
    assert.equal(formatActivitySummaryLabel(counts, "en"), "Used 2 tools");

    assert.equal(
      extractToolInlinePreview("bash", { type: "shell", command: "npm run build\nnpm test" }),
      "npm run build npm test",
    );
    assert.equal(
      extractToolInlinePreview("edit", { type: "edit", filePath: "/a/b/hub-screen.tsx" }),
      "/a/b/hub-screen.tsx",
    );
    assert.equal(
      extractToolInlinePreview("mcp__paseo__personal_bot_message_worker", {
        type: "unknown",
        input: { message: "Check Phase 5 progress" },
      }),
      "Check Phase 5 progress",
    );
  });

  it("keeps tool activity in strict chronological order before replies and folds redundant worker wake banners into preceding dispatch rows", () => {
    const blocks = buildChatFeedBlocks([
      { seqStart: 1, item: { type: "user_message", text: "更新一下 iWiki 文档" } },
      { seqStart: 2, item: { type: "tool_call", name: "personal_bot_message_worker", status: "completed" } },
      { seqStart: 3, item: { type: "tool_call", name: "personal_bot_projects_update", status: "completed" } },
      { seqStart: 4, item: { type: "assistant_message", text: "已派发 story-00 更新 iWiki。" } },
      {
        seqStart: 5,
        item: {
          type: "plugin",
          kind: PERSONAL_BOT_CARD_KIND,
          data: {
            taskTitle: "修复本地流程整集单分场(Story 00)问题",
            hostId: "srv_dev",
            hostLabel: "VM-8-247-tencentos",
            workspaceId: "wks_1",
            workspaceName: "story-00",
            agentId: "agt_1",
            status: "completed",
            summary: "旧摘要",
            provider: "pi/gemini-4-neon",
          },
        },
      },
      {
        seqStart: 6,
        item: {
          type: "user_message",
          text: "[Worker Event · Auto-Report] [COMPLETED] 修复本地流程整集单分场(Story 00)问题\n- detail",
        },
      },
      { seqStart: 7, item: { type: "tool_call", name: "personal_bot_projects_update", status: "completed" } },
      { seqStart: 8, item: { type: "assistant_message", text: "已更新并回读核验 iWiki v4 -> v5。" } },
    ]);

    assert.equal(blocks.length, 6);
    assert.equal(blocks[0]!.kind, "user");
    assert.equal(blocks[1]!.kind, "activity_group");
    if (blocks[1]!.kind === "activity_group") {
      assert.equal(blocks[1]!.items.length, 2);
      assert.equal(blocks[1]!.sealed, true);
    }
    assert.equal(blocks[2]!.kind, "assistant");
    assert.equal(blocks[3]!.kind, "dispatch");
    if (blocks[3]!.kind === "dispatch") {
      assert.equal(blocks[3]!.wakeKind, "worker");
      assert.equal(blocks[3]!.data.workspaceName, "story-00");
    }
    assert.equal(blocks[4]!.kind, "activity_group");
    if (blocks[4]!.kind === "activity_group") {
      assert.equal(blocks[4]!.items.length, 1);
      assert.equal(blocks[4]!.sealed, true);
    }
    assert.equal(blocks[5]!.kind, "assistant");
    if (blocks[5]!.kind === "assistant") {
      assert.match(blocks[5]!.text, /v4 -> v5/);
    }
  });
});
