import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { DEFAULT_PERSONAL_BOT_SETTINGS } from "../shared/contracts";
import { shouldCreateWorktreeForDispatch } from "../shared/worker-mode";
import { dispatchWorkerAcrossHosts, frameWorkerPrompt } from "../server/bot-manager";
import { buildPersonalBotSystemPrompt } from "../server/bot-tools";
import { MultiHostBridge } from "../server/host-bridge";

type PaseoApi = PluginHandlerContext["paseo"];

function createMockDispatchPaseo(options?: {
  worktreeCreateError?: Error;
  createdBranch?: string;
}) {
  const calls = {
    worktreeCreates: [] as Array<Record<string, unknown>>,
    workspaceOpens: [] as string[],
    workspaceRefs: [] as string[],
    sentPrompts: [] as string[],
    createdAgents: [] as Array<{ workspaceId: string; title?: string }>,
  };

  const makeWorkspaceHandle = (
    id: string,
    name: string,
    dir: string,
    branch?: string,
  ) => ({
    id,
    name,
    refresh: async () => ({
      id,
      title: name,
      workspaceDirectory: dir,
      ...(branch ? { branch } : {}),
    }),
    agents: {
      create: async (opts: { title?: string }) => {
        const agentId = `agent-${calls.createdAgents.length + 1}`;
        calls.createdAgents.push({ workspaceId: id, title: opts.title });
        return {
          id: agentId,
          send: async (prompt: string) => {
            calls.sentPrompts.push(prompt);
          },
        };
      },
    },
  });

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_local", label: "LocalMac" },
        hosts: [],
      }),
    },
    projects: {
      list: async () => ({
        projects: [
          {
            projectId: "prj_app",
            projectDisplayName: "demo-app",
            projectRootPath: "/repos/demo-app",
          },
        ],
      }),
    },
    providers: {
      snapshot: async () => ({
        entries: [{ provider: "claude", enabled: true, modes: [{ id: "auto", label: "Auto" }] }],
      }),
    },
    workspaces: {
      list: async () => ({ entries: [] }),
      create: async (req: Record<string, unknown>) => {
        calls.worktreeCreates.push(req);
        if (options?.worktreeCreateError) {
          throw options.worktreeCreateError;
        }
        return makeWorkspaceHandle(
          "wks_wt_1",
          String(req.title ?? "worktree-task"),
          "/repos/.worktrees/demo-app-wt",
          options?.createdBranch ?? "feat/new-task",
        );
      },
      open: async (dir: string) => {
        calls.workspaceOpens.push(dir);
        return makeWorkspaceHandle("wks_main", "demo-app", dir);
      },
      ref: (wsId: string) => {
        calls.workspaceRefs.push(wsId);
        return makeWorkspaceHandle(wsId, "existing-ops", "/repos/demo-app");
      },
    },
    agents: {
      list: async () => ({ entries: [] }),
      ref: (id: string) => ({
        refresh: async () => ({ agent: { id, archivedAt: null } }),
        timeline: { append: async () => undefined },
      }),
    },
  } as unknown as PaseoApi;

  return { paseo, calls };
}

describe("Workspace vs. Agent Tab dispatch policy & prompt tone", () => {
  it("shouldCreateWorktreeForDispatch follows Paseo task-per-workspace defaults", () => {
    // Explicit modes always win
    assert.equal(
      shouldCreateWorktreeForDispatch({ isolation: "worktree", riskLevel: "low" }),
      true,
    );
    assert.equal(
      shouldCreateWorktreeForDispatch({
        isolation: "directory",
        riskLevel: "high",
        branchName: "feat/x",
      }),
      false,
    );

    // Auto mode: medium/high risk project tasks always open a clean worktree workspace
    assert.equal(
      shouldCreateWorktreeForDispatch({ isolation: "auto", riskLevel: "medium" }),
      true,
    );
    assert.equal(
      shouldCreateWorktreeForDispatch({ isolation: "auto", riskLevel: "high" }),
      true,
    );

    // Auto mode: low-risk checks stay on main directory unless branch/baseBranch is explicit
    assert.equal(
      shouldCreateWorktreeForDispatch({ isolation: "auto", riskLevel: "low" }),
      false,
    );
    assert.equal(
      shouldCreateWorktreeForDispatch({
        isolation: "auto",
        riskLevel: "low",
        baseBranch: "origin/main",
      }),
      true,
    );
  });

  it("dispatchWorkerAcrossHosts auto-opens a worktree workspace for medium-risk project tasks even when main checkout is idle", async () => {
    const { paseo, calls } = createMockDispatchPaseo({ createdBranch: "paseo/fix-auth" });
    const bridge = new MultiHostBridge();
    try {
      const res = await dispatchWorkerAcrossHosts({
        paseo,
        bridge,
        settings: { ...DEFAULT_PERSONAL_BOT_SETTINGS, workerProvider: "claude/sonnet" },
        botAgentId: "bot-1",
        projectPathOrId: "demo-app",
        taskTitle: "Fix auth token refresh",
        prompt: "帮我看下 auth token 刷新偶发 401 的问题并修复。",
        riskLevel: "medium",
        verificationCriteria: "npm test passes",
      });

      assert.equal(calls.worktreeCreates.length, 1);
      assert.equal(calls.workspaceOpens.length, 0);
      assert.equal(res.worktreeCreated, true);
      assert.equal(res.workspaceId, "wks_wt_1");
      assert.equal(res.branchName, "paseo/fix-auth");
      assert.equal(calls.sentPrompts.length, 1);
      assert.match(calls.sentPrompts[0]!, /Done when: npm test passes/);
      assert.match(calls.sentPrompts[0]!, /At the end of your reply, briefly note:/);
    } finally {
      bridge.dispose();
    }
  });

  it("falls back to main directory for non-git dirs under auto, and respects directory / workspaceId overrides", async () => {
    // 1. Non-git fallback under isolation: "auto"
    {
      const { paseo, calls } = createMockDispatchPaseo({
        worktreeCreateError: new Error("not a git repository"),
      });
      const bridge = new MultiHostBridge();
      try {
        const res = await dispatchWorkerAcrossHosts({
          paseo,
          bridge,
          settings: { ...DEFAULT_PERSONAL_BOT_SETTINGS, workerProvider: "claude/sonnet" },
          botAgentId: "bot-1",
          projectPathOrId: "/tmp/plain-folder",
          taskTitle: "Run online eval",
          prompt: "跑一下线上评测脚本。",
          riskLevel: "medium",
        });
        assert.equal(calls.worktreeCreates.length, 1);
        assert.equal(calls.workspaceOpens.length, 1);
        assert.equal(res.worktreeCreated, false);
        assert.equal(res.workspaceId, "wks_main");
      } finally {
        bridge.dispose();
      }
    }

    // 2. Explicit isolation: "directory" skips worktree creation (ops/read-only)
    {
      const { paseo, calls } = createMockDispatchPaseo();
      const bridge = new MultiHostBridge();
      try {
        const res = await dispatchWorkerAcrossHosts({
          paseo,
          bridge,
          settings: { ...DEFAULT_PERSONAL_BOT_SETTINGS, workerProvider: "claude/sonnet" },
          botAgentId: "bot-1",
          projectPathOrId: "demo-app",
          isolation: "directory",
          taskTitle: "Online batch eval",
          prompt: "先挑 2 部少儿剧跑 local 流程评估效果。",
          riskLevel: "high",
        });
        assert.equal(calls.worktreeCreates.length, 0);
        assert.equal(calls.workspaceOpens.length, 1);
        assert.equal(res.worktreeCreated, false);
      } finally {
        bridge.dispose();
      }
    }

    // 3. Explicit workspaceId opens a sibling Agent Tab inside that workspace
    {
      const { paseo, calls } = createMockDispatchPaseo();
      const bridge = new MultiHostBridge();
      try {
        const res = await dispatchWorkerAcrossHosts({
          paseo,
          bridge,
          settings: { ...DEFAULT_PERSONAL_BOT_SETTINGS, workerProvider: "claude/sonnet" },
          botAgentId: "bot-1",
          workspaceId: "wks_ops_42",
          taskTitle: "Review uncommitted diff",
          prompt: "帮我 review 一下当前分支未提交的改动。",
          riskLevel: "low",
        });
        assert.equal(calls.worktreeCreates.length, 0);
        assert.equal(calls.workspaceOpens.length, 0);
        assert.deepEqual(calls.workspaceRefs, ["wks_ops_42"]);
        assert.equal(res.workspaceId, "wks_ops_42");
        assert.equal(res.worktreeCreated, false);
        // Low-risk prompt stays clean with zero boilerplate suffix
        assert.equal(calls.sentPrompts[0], "帮我 review 一下当前分支未提交的改动。");
      } finally {
        bridge.dispose();
      }
    }
  });

  it("frames prompts cleanly and encodes peer tone + Workspace vs. Tab guidance in system prompt", () => {
    const lowPrompt = frameWorkerPrompt("查一下今天线上报错日志。", DEFAULT_PERSONAL_BOT_SETTINGS, "low");
    assert.equal(lowPrompt, "查一下今天线上报错日志。");

    const medPrompt = frameWorkerPrompt(
      "补一下单测并修复重试边界。",
      DEFAULT_PERSONAL_BOT_SETTINGS,
      "medium",
      "npm test passes",
    );
    assert.match(medPrompt, /Done when: npm test passes/);
    assert.match(medPrompt, /- Verified:/);

    const sysPrompt = buildPersonalBotSystemPrompt(DEFAULT_PERSONAL_BOT_SETTINGS);
    assert.match(sysPrompt, /HARD ROLE BOUNDARY/);
    assert.match(sysPrompt, /NEVER fetch MR diffs/);
    assert.match(sysPrompt, /Follow Paseo's Workspace vs. Agent Tab philosophy/);
    assert.match(sysPrompt, /Write worker prompts like a direct engineering teammate/);
    assert.match(sysPrompt, /用户需要你/);
    assert.match(sysPrompt, /personal_bot_message_worker/);

    const customThreadPrompt = buildPersonalBotSystemPrompt(
      DEFAULT_PERSONAL_BOT_SETTINGS,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { title: "MR Review", threadKind: "custom" },
    );
    assert.doesNotMatch(customThreadPrompt, /Handle requests directly/);
    assert.match(customThreadPrompt, /delegating all hands-on execution/);
  });
});
