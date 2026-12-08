import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  areQuestionsAnswered,
  buildQuestionFormAnswers,
  buildQuestionSubmitResponse,
  parseQuestionFormQuestions,
} from "../shared/question-form";
import { collectSingleHostState } from "../server/bot-manager";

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
});
