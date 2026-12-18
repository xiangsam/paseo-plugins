import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ANSWERED_RECEIPT_TTL_MS,
  areQuestionsAnswered,
  buildQuestionFormAnswers,
  buildQuestionSubmitResponse,
  getNextReceiptExpiryDelayMs,
  isStructuredQuestionPermission,
  isStructuredQuestionPermissionEvent,
  parseQuestionFormQuestions,
  pruneExpiredReceipts,
} from "../shared/question-form";
import {
  collectSingleHostState,
  enrichHubWorkspacesWithLastReplies,
  formatConversationPreview,
} from "../server/bot-manager";
import { buildPersonalBotSystemPrompt } from "../server/bot-tools";
import { MultiHostBridge } from "../server/host-bridge";
import { DEFAULT_PERSONAL_BOT_SETTINGS } from "../shared/contracts";

type PaseoApi = PluginHandlerContext["paseo"];

describe("QuestionForm permission protocol & per-workspace Agent Tab listing", () => {
  it("parses multi-question multiSelect ask_user_question payloads and builds Paseo updatedInput.answers", () => {
    const rawInput = {
      questions: [
        {
          header: "SAMTIHUANG-MC1",
          question: "本机 SAMTIHUANG-MC1 上要归档哪些工作区？",
          multiSelect: true,
          options: [
            { label: "List available tools... (Recommended)", description: "昨日 08:22 起空闲" },
            { label: "MacCLIProxyAPI", description: "昨日 03:05 起空闲" },
            { label: "pi-rex-adapter", description: "昨日 03:03 起空闲" },
          ],
        },
        {
          header: "VM-8-247",
          question: "远端主机是否需要清理？",
          multiSelect: false,
          options: [
            { label: "全部保留" },
            { label: "仅清理旧标签" },
          ],
        },
      ],
    };

    const parsed = parseQuestionFormQuestions(rawInput);
    assert.ok(parsed);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.multiSelect, true);
    assert.equal(parsed[1]!.multiSelect, false);

    // Unanswered initially
    assert.equal(areQuestionsAnswered(parsed, {}, {}), false);

    // Answer Q1 with two options + Q2 with custom text
    const selected: Record<number, Set<number>> = {
      0: new Set([2, 0]),
    };
    const other: Record<number, string> = {
      1: "只关闭 2 个闲置 Agent Tab，保留工作区",
    };
    assert.equal(areQuestionsAnswered(parsed, selected, other), true);

    const answers = buildQuestionFormAnswers(parsed, selected, other);
    assert.deepEqual(answers, {
      "SAMTIHUANG-MC1": "List available tools... (Recommended), pi-rex-adapter",
      "VM-8-247": "只关闭 2 个闲置 Agent Tab，保留工作区",
    });

    const resp = buildQuestionSubmitResponse(rawInput, parsed, selected, other);
    assert.equal(resp.behavior, "allow");
    assert.deepEqual(resp.updatedInput.answers, answers);
    assert.equal(resp.updatedInput.questions, rawInput.questions);

    // Structured question classifier detects kind/name/input variants and rejects regular tool permissions
    assert.equal(isStructuredQuestionPermission({ kind: "question", name: "custom" }), true);
    assert.equal(isStructuredQuestionPermission({ name: "ask_user_question" }), true);
    assert.equal(isStructuredQuestionPermission({ name: "AskUserQuestion" }), true);
    assert.equal(isStructuredQuestionPermission({ name: "request_user_input" }), true);
    assert.equal(isStructuredQuestionPermission({ name: "tool", input: rawInput }), true);
    assert.equal(
      isStructuredQuestionPermission({ kind: "tool", name: "Bash", input: { command: "ls" } }),
      false,
    );
  });

  it("collectSingleHostState exposes all active Agent Tabs per workspace with stale flags and excludes commander", async () => {
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 48 * 3_600_000).toISOString();

    const api = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "wks_main",
              projectId: "prj_1",
              projectDisplayName: "obsidian-prism",
              title: "obsidian-prism",
              workspaceDirectory: "/repos/obsidian-prism",
              status: "idle",
            },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_running",
                workspaceId: "wks_main",
                title: "Active feature tab",
                provider: "claude",
                model: "sonnet-4",
                status: "running",
                requiresAttention: false,
                updatedAt: nowIso,
                archivedAt: null,
                background: false,
                labels: {},
              },
            },
            {
              agent: {
                id: "ag_old_tab",
                workspaceId: "wks_main",
                title: "Old finished tab",
                provider: "pi",
                model: "gemini-4-neon",
                status: "idle",
                requiresAttention: false,
                updatedAt: oldIso,
                archivedAt: null,
                background: false,
                labels: {},
              },
            },
            {
              agent: {
                id: "bot_commander",
                workspaceId: "wks_main",
                title: "Personal Bot",
                provider: "pi",
                status: "idle",
                requiresAttention: false,
                updatedAt: nowIso,
                archivedAt: null,
                background: false,
                labels: {},
              },
            },
          ],
        }),
      },
      projects: {
        list: async () => ({ projects: [] }),
      },
    } as unknown as PaseoApi;

    const collected = await collectSingleHostState(
      api,
      { serverId: "srv_local", label: "Local" },
      24,
      "bot_commander",
      null,
    );

    assert.equal(collected.workspaces.length, 1);
    const ws = collected.workspaces[0]!;
    assert.equal(ws.agentCount, 2);
    assert.ok(Array.isArray(ws.agents));
    assert.equal(ws.agents!.length, 2);
    assert.equal(ws.agents![0]!.agentId, "ag_running");
    assert.equal(ws.agents![0]!.isStale, false);
    assert.equal(ws.agents![1]!.agentId, "ag_old_tab");
    assert.equal(ws.agents![1]!.isStale, true);
  });

  it("formatConversationPreview preserves closing questions on long/truncated replies & enrichHubWorkspacesWithLastReplies enriches idle tabs", async () => {
    const longPrefix = "已完成 SFT 数据集清洗与初步训练配置对比分析。".repeat(25);
    const closingQuestion = "请问你是希望我直接用 LoRA rank=32 开跑全量 SFT，还是先用 1k 样本做一轮消融实验？";
    const fullReply = `${longPrefix}\n\n${closingQuestion}`;

    // Case 1: Truncated message carrying tailText (e.g. from inspect-worker)
    const truncatedPreview = formatConversationPreview([
      { type: "user_message", text: "/model" },
      {
        type: "assistant_message",
        text: `${fullReply.slice(0, 400)}\n… [truncated, 500 chars omitted]`,
        tailText: fullReply.slice(-280),
        truncated: true,
      },
    ]);
    assert.equal(truncatedPreview.observedMessages, 2);
    assert.equal(truncatedPreview.lastMessageRole, "assistant");
    assert.ok(truncatedPreview.lastMessagePreview?.includes("LoRA rank=32"));
    assert.ok(truncatedPreview.lastMessagePreview?.includes("消融实验？"));

    // Case 2: enrichHubWorkspacesWithLastReplies skips running tabs and enriches idle tabs
    const inspectedIds: string[] = [];
    const workspaces = [
      {
        hostId: "srv_remote",
        hostLabel: "VM-8-247",
        id: "wks_sft",
        projectId: "prj_sft",
        projectName: "sft",
        title: "sft",
        directory: "/data/sft",
        status: "idle",
        agentCount: 2,
        runningCount: 1,
        attentionCount: 0,
        primaryAgentId: "c1e526d4",
        lastActivityAt: "2026-12-07T09:00:00Z",
        isStale: false,
        agents: [
          {
            agentId: "ag_busy",
            title: "Training run",
            provider: "claude/sonnet",
            status: "running" as const,
            updatedAt: "2026-12-08T03:00:00Z",
            isDispatched: true,
            isStale: false,
          },
          {
            agentId: "c1e526d4",
            title: "/model",
            provider: "pi/gemini-4-neon",
            status: "idle" as const,
            updatedAt: "2026-12-07T09:00:00Z",
            isDispatched: false,
            isStale: false,
          },
        ],
      },
    ];

    const bridge = new MultiHostBridge();
    try {
      const enriched = await enrichHubWorkspacesWithLastReplies(
        {} as unknown as PaseoApi,
        bridge,
        workspaces,
        async (_paseo, _bridge, input) => {
          inspectedIds.push(input.agentId);
          return {
            hostId: "srv_remote",
            hostLabel: "VM-8-247",
            agentId: input.agentId,
            recentMessages: [
              { type: "user_message", text: "/model" },
              {
                type: "assistant_message",
                text: `${fullReply.slice(0, 400)}\n… [truncated, 500 chars omitted]`,
                tailText: fullReply.slice(-280),
                truncated: true,
              },
            ],
          } as unknown as Awaited<ReturnType<typeof import("../server/bot-manager").inspectWorkerAcrossHosts>>;
        },
      );

      assert.deepEqual(inspectedIds, ["c1e526d4"]);
      const sftTab = enriched[0]!.agents![1]!;
      assert.equal(sftTab.observedMessages, 2);
      assert.equal(sftTab.lastMessageRole, "assistant");
      assert.ok(sftTab.lastMessagePreview?.includes("消融实验？"));
      // Running tab untouched
      assert.equal(enriched[0]!.agents![0]!.lastMessagePreview, undefined);
    } finally {
      bridge.dispose();
    }

    // System prompt enforces evidence-based cleanup audit
    const sysPrompt = buildPersonalBotSystemPrompt(DEFAULT_PERSONAL_BOT_SETTINGS);
    assert.match(sysPrompt, /Cleanup Audit Rule/);
    assert.match(sysPrompt, /includeLastReply: true/);
    assert.match(sysPrompt, /DO NOT recommend closing/);
  });

  it("expires answered receipts after TTL and computes the next expiry delay", () => {
    const base = 1_700_000_000_000;
    const receipts = [
      { id: "old", answeredAt: base - ANSWERED_RECEIPT_TTL_MS },
      { id: "mid", answeredAt: base - 5_000 },
      { id: "new", answeredAt: base - 1_200 },
    ];

    const kept = pruneExpiredReceipts(receipts, base);
    assert.deepEqual(
      kept.map((r) => r.id),
      ["mid", "new"],
    );
    assert.equal(getNextReceiptExpiryDelayMs(kept, base), ANSWERED_RECEIPT_TTL_MS - 5_000);

    // After mid expires, only new remains
    const afterMid = base + (ANSWERED_RECEIPT_TTL_MS - 5_000);
    const kept2 = pruneExpiredReceipts(kept, afterMid);
    assert.deepEqual(
      kept2.map((r) => r.id),
      ["new"],
    );
    assert.equal(getNextReceiptExpiryDelayMs(kept2, afterMid), 3_800);

    // Empty returns null
    assert.equal(getNextReceiptExpiryDelayMs([], afterMid), null);
    assert.deepEqual(pruneExpiredReceipts([], afterMid), []);
  });

  it("detects structured question permission hook events across Claude, Pi, Codex, and MCP variants", () => {
    assert.equal(
      isStructuredQuestionPermissionEvent({ id: "p1", name: "AskUserQuestion", kind: "question" }),
      true,
    );
    assert.equal(
      isStructuredQuestionPermissionEvent({ id: "p2", name: "mcp_ide-tools_ask_user_question" }),
      true,
    );
    assert.equal(
      isStructuredQuestionPermissionEvent(
        { id: "p3", name: "tool_call" },
        [{ id: "p3", kind: "question", name: "AskUserQuestion" }],
      ),
      true,
    );
    assert.equal(
      isStructuredQuestionPermissionEvent(
        { id: "p4", name: "Bash", kind: "tool" },
        [{ id: "p4", name: "Bash", kind: "tool" }],
      ),
      false,
    );
  });
});
