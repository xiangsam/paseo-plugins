import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractToolInlinePreview,
  formatActivitySummaryLabel,
  summarizeActivitySteps,
  type ActivityStepItem,
} from "../shared/activity-summary";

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
});
