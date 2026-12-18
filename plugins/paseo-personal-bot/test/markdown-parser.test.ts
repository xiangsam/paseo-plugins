import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractActiveAtMentionQuery,
  fileUrlToDisplayPath,
  formatReplyQuotePreview,
  INBOX_FEED_CONTEXT_END,
  INBOX_FEED_CONTEXT_START,
  isDecisionRequestMessage,
  isDecisionResolvedByRules,
  parseFileUrlTarget,
  parseMarkdownBlocks,
  parseMarkdownInline,
  parsePaseoDeepLink,
  parseQuotedUserMessage,
  parseSystemWakeBanner,
  resolveAgentMentionDisplay,
  shouldFoldSystemWakeIntoDispatch,
  stripInboxFeedContextBlock,
  stripLeadingRouteEchoLine,
  stripMarkdownForPreview,
  stripMentionRange,
} from "../shared/markdown-parser";
import { buildWorkerWakePrompt } from "../server/commander-wake";
import {
  parseSshConfigEntries,
  resolveSshTargetsForHosts,
  shellQuotePosix,
} from "../server/file-preview";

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
    assert.match(prompt, /paseo:\/\/agent\/srv_remote\/worker-1/);
  });

  it("parses file:// line anchors, paseo:// deep links, and auto-resolves remote SSH targets from ~/.ssh/config", () => {
    assert.deepEqual(parseFileUrlTarget("file:///cfs/ep01/episode.final.md#L12-L45"), {
      path: "/cfs/ep01/episode.final.md",
      lineStart: 12,
      lineEnd: 45,
    });
    assert.deepEqual(parseFileUrlTarget("file:///data/app.ts:88:4"), {
      path: "/data/app.ts",
      lineStart: 88,
    });

    assert.deepEqual(
      parsePaseoDeepLink("paseo://agent/srv_U6vcWvLIk8pd/c1e526d4-0000"),
      { kind: "agent", hostId: "srv_U6vcWvLIk8pd", agentId: "c1e526d4-0000" },
    );
    assert.deepEqual(
      parsePaseoDeepLink("paseo://workspace/srv_U6vcWvLIk8pd/wks_9bcd"),
      { kind: "workspace", hostId: "srv_U6vcWvLIk8pd", workspaceId: "wks_9bcd" },
    );
    assert.deepEqual(parsePaseoDeepLink("paseo://agent/c1e526d4"), {
      kind: "agent",
      agentId: "c1e526d4",
    });

    const sshConfig = [
      "Host *",
      "  ServerAliveInterval 60",
      "Host dev",
      "  HostName 9.135.8.247",
      "  User samrito",
      "Host 9.135.8.247",
      "  User samrito",
    ].join("\n");
    const parsedSsh = parseSshConfigEntries(sshConfig);
    assert.equal(parsedSsh.length, 2);

    // Auto-matches VM-8-247-tencentos -> "dev" before raw IP "9.135.8.247"
    const targets = resolveSshTargetsForHosts({
      sshConfigRaw: sshConfig,
      remoteHosts: [{ serverId: "srv_U6vcWvLIk8pd", label: "VM-8-247-tencentos" }],
    });
    assert.deepEqual(
      targets.map((t) => t.sshTarget),
      ["dev", "9.135.8.247"],
    );

    // Explicit override wins over auto-match
    const explicitTargets = resolveSshTargetsForHosts({
      remoteSshHosts: "VM-8-247-tencentos=custom-dev",
      sshConfigRaw: sshConfig,
      remoteHosts: [{ serverId: "srv_U6vcWvLIk8pd", label: "VM-8-247-tencentos" }],
    });
    assert.equal(explicitTargets[0]!.sshTarget, "custom-dev");

    // POSIX quoting protects filenames with spaces & single quotes
    assert.equal(shellQuotePosix("/cfs/a b/it's.md"), "'/cfs/a b/it'\\''s.md'");
  });

  it("collapses all automated wake/sync/heartbeat/routine prompts into compact banners while leaving normal user prompts untouched", () => {
    assert.deepEqual(
      parseSystemWakeBanner("[Worker Event · Auto-Report] [COMPLETED] Task A\n- detail"),
      { kind: "worker", summary: "[COMPLETED] Task A" },
    );
    assert.deepEqual(
      parseSystemWakeBanner("[Worker Events · Batched Auto-Report (3)]\n- a\n- b"),
      { kind: "worker", summary: "3 updates" },
    );
    assert.deepEqual(
      parseSystemWakeBanner("[Session Activity · Auto-Sync] [COMPLETED] master流程接入easygraph\n- detail"),
      { kind: "sync", summary: "[COMPLETED] master流程接入easygraph" },
    );
    const hb = parseSystemWakeBanner(
      "[Proactive Chief-of-Staff Heartbeat · Tiered Autonomy]\n\nUninvestigated Error Sessions:\n- [sft · c1e526d4](paseo://agent/srv/c1)",
    );
    assert.equal(hb?.kind, "heartbeat");
    assert.match(hb!.summary, /sft/);

    assert.deepEqual(
      parseSystemWakeBanner("[Scheduled Routine: Daily Wrap-up]\n\nPrompt body"),
      { kind: "routine", summary: "Daily Wrap-up" },
    );
    assert.equal(parseSystemWakeBanner("帮我看看 hot_graphv3 最新进度"), null);

    // Worker & sync wakes fold into preceding DispatchCards; heartbeat & routine remain standalone
    assert.equal(
      shouldFoldSystemWakeIntoDispatch(
        parseSystemWakeBanner("[Worker Event · Auto-Report] [COMPLETED] Task A"),
      ),
      true,
    );
    assert.equal(
      shouldFoldSystemWakeIntoDispatch(
        parseSystemWakeBanner("[Session Activity · Auto-Sync] [COMPLETED] Task B"),
      ),
      true,
    );
    assert.equal(shouldFoldSystemWakeIntoDispatch(hb), false);
    assert.equal(
      shouldFoldSystemWakeIntoDispatch(
        parseSystemWakeBanner("[Scheduled Routine: Daily Wrap-up]\n\nPrompt body"),
      ),
      false,
    );
    assert.equal(shouldFoldSystemWakeIntoDispatch(null), false);

    // Preview cleaner strips horizontal rules and stray ellipsis-only fragments
    assert.equal(stripMarkdownForPreview("---\n\n..."), "");
    assert.equal(
      stripMarkdownForPreview("---\n## **Summary**\n- Done [PR #1](https://example.com)\n..."),
      "Summary\nDone PR #1",
    );

    // Strip legacy standalone "→ host / project / track" echo line on line 1 while preserving real replies
    assert.equal(
      stripLeadingRouteEchoLine("→ `VM-8-247-tencentos / hot_graphv3 / easygraph`\n\n- 已下发处理"),
      "- 已下发处理",
    );
    assert.equal(
      stripLeadingRouteEchoLine("→ VM-8-247-tencentos / anime_director / story-00\n正文第一行"),
      "正文第一行",
    );
    assert.equal(
      stripLeadingRouteEchoLine("- 已下发处理：正常回复不误伤"),
      "- 已下发处理：正常回复不误伤",
    );
  });

  it("unifies long worker titles and short hex IDs into one canonical member mention pill with harness provider", () => {
    const entity = {
      agentId: "987799f1-2a3b-4c5d-8e9f-001122334455",
      entityTitle: "Pi 接力同步 run_phase5_v1.sh 并重拉作业 817970774",
      workspaceName: "sft",
      provider: "pi/magpie/group/opus-5.5",
    };

    const fromLongLink = resolveAgentMentionDisplay({
      ...entity,
      fallbackText: "Pi 接力同步 run_phase5_v1.sh 并重拉作业 817970774",
    });
    const fromShortHex = resolveAgentMentionDisplay({
      ...entity,
      fallbackText: "987799f1",
    });

    assert.equal(fromLongLink.providerBase, "pi");
    assert.equal(fromShortHex.providerBase, "pi");
    assert.equal(
      fromLongLink.label,
      fromShortHex.label,
      "long title link and short hex ID pointing to the same worker must unify to the exact same pill label",
    );
    assert.ok(
      !fromLongLink.label.startsWith("Pi "),
      "redundant leading harness name should be stripped since the harness icon sits inside the pill",
    );
    assert.ok(fromLongLink.label.length <= 22);

    // Resume-session boilerplate falls back cleanly to workspaceName + short id
    const resumed = resolveAgentMentionDisplay({
      agentId: "01a1d3e1-447e-750f-aeed-173db33508f4",
      entityTitle: "接续这个pi session任务: 01a1d3e1-447e-750f-aeed-173db33508f4",
      workspaceName: "master流程接入easygraph",
      provider: "pi/magpie/group/opus-5.5",
      fallbackText: "接续这个pi session任务: 01a1d3e1-447e-750f-aeed-173db33508f4",
    });
    assert.equal(resumed.providerBase, "pi");
    assert.match(resumed.label, /master流程/);
    assert.match(resumed.label, /01a1/);

    // Takeover banner folds cleanly into sync kind
    assert.deepEqual(
      parseSystemWakeBanner("[Session Handed Off by User · Takeover] SFT Training"),
      { kind: "sync", summary: "SFT Training" },
    );
  });

  it("formats reply quotes cleanly without raw markdown or broken paseo:// URLs and parses legacy quoted user bubbles", () => {
    const assistantMsg = [
      "- **已接管（`VM-8-247-tencentos` / `hot_graphv3`）**：[帮我审查01a17b80-7ab9-72ce-a7f8-7e8c878d87d6这个pi session的任务。我希望能](paseo://agent/srv_U6vcWvLIk8pd/c645564f-17ec-4b96-accc-e277824eb7bd) 已只读核查 Venus `6670263`。",
      "- **需要你拍板**：**Option A（推荐）** 授权立即启动 Step 1。",
    ].join("\n");

    const preview = formatReplyQuotePreview(assistantMsg, 96);
    assert.ok(!preview.includes("**"), "bold markers must be stripped");
    assert.ok(!preview.includes("`"), "backticks must be stripped");
    assert.ok(!preview.includes("paseo://"), "raw paseo:// URL must never leak into quote preview");
    assert.ok(preview.includes("@帮我审查"), "agent link should collapse into compact @mention");
    assert.ok(preview.includes("已接管（VM-8-247-tencentos / hot_graphv3）"));

    // Legacy already-sent bubble with a truncated URL mid-link should still render cleanly
    const legacyBroken =
      "> - **已接管（`VM-8-247-tencentos` / `hot_graphv3`）**：[帮我审查01a17b80-7ab9-72ce-a7f8-7e8c878d87d6这个pi session的任务。我希望能](paseo://agent/srv_U6vcWvLIk8p\n\n可以，按OptionA吧";
    const parsed = parseQuotedUserMessage(legacyBroken);
    assert.ok(parsed);
    assert.equal(parsed.body, "可以，按OptionA吧");
    assert.ok(!parsed.quote.includes("paseo://"), "truncated legacy URL should be repaired cleanly");
    assert.ok(!parsed.quote.includes("**"));
    assert.ok(!parsed.quote.includes("`"));
    assert.ok(parsed.quote.includes("@帮我审查"));

    // Normal user messages without a quote prefix return null
    assert.equal(parseQuotedUserMessage("直接回复，没有引用"), null);
  });

  it("detects decision-requesting assistant messages accurately without flagging routine status acks", () => {
    assert.equal(
      isDecisionRequestMessage(
        "巡检确认两项 Needs Your Call 均尚未推进，现汇总供你一键拍板（直接回如 1A 2A 即可）",
      ),
      true,
    );
    assert.equal(
      isDecisionRequestMessage(
        "需要你拍板：Option A（推荐）先快进推 main；或 Option B 暂缓发版。",
      ),
      true,
    );
    assert.equal(
      isDecisionRequestMessage("请确认下一步：方案 A 直接切灰度，方案 B 继续观察 24h。"),
      true,
    );
    assert.equal(
      isDecisionRequestMessage(
        "已在 VM-8-247-tencentos 派发任务。无需回复，完成后会自动回报生效状态与集群概况。",
      ),
      false,
    );
    // Passive Elevator Brief footer ("Needs your call? 无需回复..." & bold Chinese variants) must NOT trigger unread decision badge!
    assert.equal(
      isDecisionRequestMessage(
        "已拉通 #sft 与 #hot_graphv3。\n\nNeeds your call? 无需回复，等只读盘点跑完后，我把逐字段精简清单与「仅改图谱输入 vs 图谱+SFT 同步改」方案一并带回来给你拍板。",
      ),
      false,
    );
    assert.equal(
      isDecisionRequestMessage(
        "已开独立 worktree 派发处理。\n\n**需要你拍板吗？** 无需回复，等 Worker 跑完发版后我直接向你汇报结果。",
      ),
      false,
    );
    assert.equal(
      isDecisionRequestMessage(
        "本次为只读巡检，不需要你拍板，跑完后我直接汇总结论。",
      ),
      false,
    );
    assert.equal(
      isDecisionRequestMessage(
        "**需要你拍板吗？** 需要，请确认是否直接合入 master。",
      ),
      true,
    );
    // Active Option A/B choice still triggers even when mentioning passive fallback for "if not changing"
    assert.equal(
      isDecisionRequestMessage(
        "是否需要拍板：Worker 当前空闲，若暂不继续改动无需回复；如需立刻推进优化，请告诉我走 方案 A（推荐）：上游补全摘要，还是 方案 B：放宽兜底。",
      ),
      true,
    );
    assert.equal(isDecisionRequestMessage("好的"), false);
  });

  it("extracts active @topic mention queries and strips selected mention ranges cleanly", () => {
    assert.deepEqual(extractActiveAtMentionQuery("@", 1), { start: 0, end: 1, query: "" });
    assert.deepEqual(extractActiveAtMentionQuery("@hot_g", 6), {
      start: 0,
      end: 6,
      query: "hot_g",
    });
    assert.deepEqual(extractActiveAtMentionQuery("帮我看看 ＠anime", 11), {
      start: 5,
      end: 11,
      query: "anime",
    });
    // Mid-string cursor should extract only the mention before the caret
    assert.deepEqual(extractActiveAtMentionQuery("先查 @hot 的进度", 7), {
      start: 3,
      end: 7,
      query: "hot",
    });
    // Email addresses must never trigger topic autocomplete
    assert.equal(extractActiveAtMentionQuery("contact user@example.com", 24), null);

    // Stripping leading mention leaves clean text at caret 0
    assert.deepEqual(stripMentionRange("@hot_g 帮我跑单测", 0, 6), {
      text: "帮我跑单测",
      cursor: 0,
    });
    // Stripping mid-sentence mention preserves surrounding spacing cleanly
    assert.deepEqual(stripMentionRange("先看 @hot 进展", 3, 7), {
      text: "先看 进展",
      cursor: 3,
    });
  });

  it("matches bot-resolved decision rules by thread, subset keywords, and timestamp bounds", () => {
    const t0 = 1_700_000_000_000;
    const rules = [
      {
        threadAgentId: "thread-anime",
        resolvedAtMs: t0 + 10_000,
        resolveAllPrior: false,
        keywords: ["mvp-vlm", "重跑抽帧"],
      },
      {
        threadAgentId: "thread-hot",
        resolvedAtMs: t0 + 20_000,
        resolveAllPrior: true,
        keywords: [],
      },
    ];

    // Subset rule marks ONLY the handled decision in thread-anime as read
    assert.equal(
      isDecisionResolvedByRules(
        {
          threadAgentId: "thread-anime",
          text: "关于 mvp-vlm 的 Option A/B 请确认",
          timestampMs: t0 + 5_000,
        },
        rules,
      ),
      true,
    );
    assert.equal(
      isDecisionResolvedByRules(
        {
          threadAgentId: "thread-anime",
          text: "另一个待决策：是否合并字幕对齐脚本 PR？",
          timestampMs: t0 + 6_000,
        },
        rules,
      ),
      false,
    );

    // Future decisions created AFTER resolvedAtMs stay unread
    assert.equal(
      isDecisionResolvedByRules(
        {
          threadAgentId: "thread-hot",
          text: "新的需要拍板的问题：Option A / Option B",
          timestampMs: t0 + 60_000,
        },
        rules,
      ),
      false,
    );
    // Prior decisions in thread-hot are resolved by resolveAllPrior
    assert.equal(
      isDecisionResolvedByRules(
        {
          threadAgentId: "thread-hot",
          text: "旧的待拍板：Option A / Option B",
          timestampMs: t0 + 10_000,
        },
        rules,
      ),
      true,
    );
    // Thread isolation: rules from thread-hot never affect thread-ocr
    assert.equal(
      isDecisionResolvedByRules(
        {
          threadAgentId: "thread-ocr",
          text: "旧的待拍板：Option A / Option B",
          timestampMs: t0 + 10_000,
        },
        rules,
      ),
      false,
    );
  });

  it("strips hidden Unified Inbox feed context envelopes cleanly while preserving quoted replies and body", () => {
    const wrapped = [
      INBOX_FEED_CONTEXT_START,
      "[Unified Inbox Recent Thread Feed — Context Only]",
      '1. #director_artifact (2m ago · thread="director_artifact"): 已拉起本地 8797 预览',
      INBOX_FEED_CONTEXT_END,
      "",
      "我需要在123看这个版本呀，不希望本地开一个。",
    ].join("\n");

    assert.equal(
      stripInboxFeedContextBlock(wrapped),
      "我需要在123看这个版本呀，不希望本地开一个。",
    );
    assert.equal(stripInboxFeedContextBlock("普通消息不变"), "普通消息不变");

    const wrappedQuote = [
      INBOX_FEED_CONTEXT_START,
      "1. #director_artifact (1m ago)",
      INBOX_FEED_CONTEXT_END,
      "",
      "> 已拉起本地 8797 预览",
      "",
      "改成发 123 吧",
    ].join("\n");
    const parsedQuote = parseQuotedUserMessage(wrappedQuote);
    assert.ok(parsedQuote);
    assert.equal(parsedQuote.quote, "已拉起本地 8797 预览");
    assert.equal(parsedQuote.body, "改成发 123 吧");
  });
});
