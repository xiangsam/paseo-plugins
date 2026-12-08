import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fileUrlToDisplayPath,
  parseMarkdownBlocks,
  parseMarkdownInline,
} from "../shared/markdown-parser";
import { buildWorkerWakePrompt } from "../server/commander-wake";

describe("Markdown parser & auto-report readability", () => {
  it("parses file:// links cleanly instead of dumping raw paths", () => {
    const line =
      "146/146 全部命中总表 [manifest_1916.csv](file:///data/home/samrito/manifest_1916.csv)（明细见 [audit.json](file:///data/home/samrito/audit.json)）。";
    const nodes = parseMarkdownInline(line);
    const links = nodes.filter((n) => n.type === "link");
    assert.equal(links.length, 2);
    assert.equal(links[0]!.isFile, true);
    assert.equal(links[0]!.url, "file:///data/home/samrito/manifest_1916.csv");
    assert.deepEqual(links[0]!.children, [{ type: "text", text: "manifest_1916.csv" }]);
    assert.equal(
      fileUrlToDisplayPath("file:///data/home/samrito/manifest%201.csv"),
      "/data/home/samrito/manifest 1.csv",
    );
  });

  it("recursively parses inline code and links nested inside bold text", () => {
    const line = '**2 部代表剧纯国产 `pipeline_mode="local"` 试跑通过**';
    const nodes = parseMarkdownInline(line);
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0]!.type, "bold");
    if (nodes[0]!.type === "bold") {
      assert.deepEqual(nodes[0]!.children, [
        { type: "text", text: "2 部代表剧纯国产 " },
        { type: "code", text: 'pipeline_mode="local"' },
        { type: "text", text: " 试跑通过" },
      ]);
    }
  });

  it("preserves nested list indentation depths and mixed ordered/unordered sublists", () => {
    const md = [
      "- **核对完成**",
      "  - 146 部全部命中",
      "  - 2 部试跑通过：",
      "    - 《米小圈上学记4》",
      "    - 《尼可姐姐的玩具屋》",
      "1. 下一步确认",
      "   - 确认是否全量跑剩余 144 部",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]!.type, "list");
    if (blocks[0]!.type === "list") {
      assert.deepEqual(
        blocks[0]!.items.map((item) => ({ depth: item.depth, ordered: item.ordered, marker: item.marker })),
        [
          { depth: 0, ordered: false, marker: "•" },
          { depth: 1, ordered: false, marker: "•" },
          { depth: 1, ordered: false, marker: "•" },
          { depth: 2, ordered: false, marker: "•" },
          { depth: 2, ordered: false, marker: "•" },
          { depth: 0, ordered: true, marker: "1." },
          { depth: 1, ordered: false, marker: "•" },
        ],
      );
    }
  });

  it("auto-report wake prompt instructs scannable layout in the user's language without forced English labels", () => {
    const prompt = buildWorkerWakePrompt(
      {
        botAgentId: "bot-1",
        workerAgentId: "worker-1",
        hostId: "srv_remote",
        hostLabel: "VM-8-247",
        workspaceId: "wks_1",
        workspaceName: "运行维护",
        taskTitle: "试跑 2 部少儿剧",
        status: "completed",
        riskLevel: "medium",
        summary: "2 部均已完成",
      },
      "balanced",
    );
    assert.match(prompt, /in the user's language/);
    assert.match(prompt, /NEVER paste English boilerplate labels/);
    assert.match(prompt, /flat 1-level bullets/);
  });
});
