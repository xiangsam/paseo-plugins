import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { DEFAULT_PERSONAL_BOT_SETTINGS } from "../shared/contracts";
import {
  buildReadOnlyToolPolicy,
  pickReadOnlyModeId,
  shouldCreateWorktreeForDispatch,
} from "../shared/worker-mode";
import {
  cleanWorkerPromptText,
  detectThirdPersonRelayPrompt,
  dispatchWorkerAcrossHosts,
  frameWorkerPrompt,
} from "../server/bot-manager";
import { buildPersonalBotSystemPrompt, createPersonalBotTools } from "../server/bot-tools";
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
    createdAgents: [] as Array<{
      workspaceId: string;
      title?: string;
      config?: Record<string, unknown>;
    }>,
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
      create: async (opts: { title?: string; config?: Record<string, unknown> }) => {
        const agentId = `agent-${calls.createdAgents.length + 1}`;
        calls.createdAgents.push({ workspaceId: id, title: opts.title, config: opts.config });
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

    const noisyMarkdown = [
      "### 任务说明",
      "已经确认按 Option A 执行：**开启独立 IP 并重建单副本，保持当前 `16C/30G` 规格不缩容**：",
      "",
      "1. **开启独立 IP**：为 `hot_platform.director_artifact`（`test`）开启 `independent_ip_enabled=true`。",
      "2. **安全重建单副本（防 SQLite 双写） **：检查 `src/*.ts` 与 `__init__.py` 及 [健康检查](http://example.com/health/live)。",
      "---",
      "```json",
      "{\"keep\": \"**verbatim** `code`\"}",
      "```",
    ].join("\n");
    const cleanedPrompt = cleanWorkerPromptText(noisyMarkdown);
    assert.ok(!cleanedPrompt.includes("**开启"));
    assert.ok(!cleanedPrompt.includes("### "));
    assert.ok(cleanedPrompt.includes("开启独立 IP 并重建单副本，保持当前 16C/30G 规格不缩容"));
    assert.ok(cleanedPrompt.includes("2. 安全重建单副本（防 SQLite 双写）："));
    assert.ok(cleanedPrompt.includes("src/*.ts"), "preserves globs");
    assert.ok(cleanedPrompt.includes("__init__.py"), "preserves dunder identifiers");
    assert.ok(cleanedPrompt.includes("健康检查 (http://example.com/health/live)"));
    assert.ok(cleanedPrompt.includes("{\"keep\": \"**verbatim** `code`\"}"), "preserves fenced code blocks verbatim");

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
    assert.match(customThreadPrompt, /personal_bot_notify_user/);
  });

  it("enforces read-only ToolPolicy, non-bypass mode, and main-directory reuse when readOnly=true", async () => {
    assert.equal(
      shouldCreateWorktreeForDispatch({ isolation: "auto", riskLevel: "medium", readOnly: true }),
      false,
    );
    assert.equal(
      pickReadOnlyModeId([
        { id: "bypassPermissions" },
        { id: "acceptEdits" },
        { id: "plan" },
        { id: "default" },
      ]),
      "plan",
    );
    const policy = buildReadOnlyToolPolicy("Vesper");
    assert.equal(policy.unmatched, "deny");
    assert.ok(policy.preapproved.some((t) => t.kind === "tool" && t.name === "Read"));
    assert.ok(policy.preapproved.some((t) => t.kind === "tool" && t.name === "read"));

    const { paseo, calls } = createMockDispatchPaseo();
    const bridge = new MultiHostBridge();
    try {
      const res = await dispatchWorkerAcrossHosts({
        paseo,
        bridge,
        settings: DEFAULT_PERSONAL_BOT_SETTINGS,
        botAgentId: "bot-1",
        projectPathOrId: "obsidian-prism",
        taskTitle: "Read-only architecture audit",
        prompt: "Review module boundaries without editing files.",
        riskLevel: "medium",
        readOnly: true,
      });
      assert.equal(res.readOnly, true);
      assert.equal(res.worktreeCreated, false);
      assert.equal(calls.worktreeCreates.length, 0);
      assert.equal(calls.workspaceOpens.length, 1);
      const createdCfg = calls.createdAgents[0]?.config;
      assert.ok(createdCfg?.toolPolicy, "expected protocol-level toolPolicy on readOnly worker");
      assert.equal((createdCfg?.toolPolicy as { unmatched?: string }).unmatched, "deny");
    } finally {
      bridge.dispose();
    }
  });

  it("exposes personal_bot_notify_user tool delegating to AgentToolContext.notifications", async () => {
    const bridge = new MultiHostBridge();
    try {
      const tools = createPersonalBotTools(async () => DEFAULT_PERSONAL_BOT_SETTINGS, bridge);
      const notifyTool = tools.find((t) => t.name === "personal_bot_notify_user");
      assert.ok(notifyTool, "expected personal_bot_notify_user tool");

      const sent: Array<Record<string, unknown>> = [];
      const result = await notifyTool.execute(
        {
          title: "Deploy blocked",
          body: "Canary health check failed on staging.",
          key: "canary-fail-1",
        },
        {
          agent: {
            id: "bot-1",
            workspaceId: "wks-bot",
            parentAgentId: null,
            provider: "claude",
            cwd: "/tmp",
            title: "Vesper",
            background: true,
            metadata: {},
          },
          paseo: {} as PaseoApi,
          signal: new AbortController().signal,
          notifications: {
            send: async (input) => {
              sent.push(input as unknown as Record<string, unknown>);
              return { status: "suppressed", reason: "focused" };
            },
          },
        },
      );
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.title, "Deploy blocked");
      const parsed = JSON.parse(result.text ?? "{}");
      assert.equal(parsed.ok, true);
      assert.equal(parsed.status, "suppressed");
      assert.equal(parsed.reason, "focused");
    } finally {
      bridge.dispose();
    }
  });

  it("blocks third-person relay phrasing in dispatch and message_worker while allowing end-user product mentions", async () => {
    const offendingPrompts = [
      "用户正在试用 123 看板（http://21.90.138.220:8080），提出了两个需求让我们评估可行性。",
      "用户已拍板按 Option A 一并修复刚刚排查出的 123 看板两个问题。",
      "纠偏一下：用户指的 Pi Durable 是 https://github.com/earendil-works/pi/tree/main/packages/durable。",
      "用户觉得现在界面里「太多大方框套小方框」，希望简化层级。",
      "用户需要你检查一下今天的线上日志。",
      "按用户要求，把这两个接口合并。",
      "The user wants you to inspect the staging container logs.",
      "The user approved Option A; please implement and run tests.",
      "Per the user's request, keep the API strictly read-only.",
    ];
    for (const p of offendingPrompts) {
      assert.ok(
        detectThirdPersonRelayPrompt(p),
        `expected relay phrasing to be detected in: ${p}`,
      );
    }

    const cleanPrompts = [
      "现在 123 看板（http://21.90.138.220:8080）前端太多大方框套小方框，帮我只读评估两件事：1. 视觉层级降噪；2. 放一个只读 Pi Durable Agent 帮助用户跨版本分析图谱节点与结构问题。",
      "按 Option A 一并修复 pending-l2 500 和全状态搜索性能瓶颈，跑通单测并部署到 123 test 验证。",
      "纠偏一下，我们要核查的是 https://github.com/earendil-works/pi/tree/main/packages/durable。",
      "排查普通用户登录失败、终端用户权限校验以及用户测试环境并发超时问题。",
      "Allow the user to filter runs by date and show an error when the user clicks Save.",
      "只读检查下面这段日志：\n```txt\n用户正在试用旧版本\n```",
    ];
    for (const p of cleanPrompts) {
      assert.equal(
        detectThirdPersonRelayPrompt(p),
        null,
        `expected NO false positive for: ${p}`,
      );
    }

    const { paseo, calls } = createMockDispatchPaseo();
    const bridge = new MultiHostBridge();
    try {
      const tools = createPersonalBotTools(async () => DEFAULT_PERSONAL_BOT_SETTINGS, bridge);
      const dispatchTool = tools.find((t) => t.name === "personal_bot_dispatch");
      const messageTool = tools.find((t) => t.name === "personal_bot_message_worker");
      assert.ok(dispatchTool && messageTool);

      const ctx = {
        agent: {
          id: "bot-1",
          workspaceId: "wks-bot",
          parentAgentId: null,
          provider: "pi",
          cwd: "/tmp",
          title: "Vesper",
          background: true,
          metadata: {},
        },
        paseo,
        signal: new AbortController().signal,
        notifications: {
          send: async () => ({ status: "sent" as const, notificationId: "notif-1" }),
        },
      };

      const dispatchRes = await dispatchTool.execute(
        {
          project: "hot_graphv3",
          taskTitle: "评估看板优化",
          prompt: "用户正在试用 123 看板，提出了两个需求让我们评估可行性。",
          riskLevel: "low",
        },
        ctx,
      );
      assert.equal(dispatchRes.isError, true);
      assert.match(dispatchRes.text ?? "", /third-person relay phrasing/);
      assert.equal(calls.worktreeCreates.length, 0, "must not create worktree on rejected prompt");
      assert.equal(calls.createdAgents.length, 0, "must not spawn agent on rejected prompt");

      const msgRes = await messageTool.execute(
        {
          agentId: "worker-1",
          prompt: "纠偏一下：用户指的 Pi Durable 是 packages/durable。",
        },
        ctx,
      );
      assert.equal(msgRes.isError, true);
      assert.match(msgRes.text ?? "", /third-person relay phrasing/);
      assert.equal(calls.sentPrompts.length, 0, "must not send message on rejected prompt");
    } finally {
      bridge.dispose();
    }
  });
});
