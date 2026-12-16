import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  BOT_ROLE_COMMANDER,
  BOT_ROLE_LABEL,
  BOT_THREAD_KIND_LABEL,
  BOT_THREAD_PROJECT_LABEL,
  DEFAULT_PERSONAL_BOT_SETTINGS,
  normalizeProjectThreadKey,
  type DispatchCardData,
  type PersonalBotSettings,
} from "../shared/contracts";
import {
  buildUnifiedInboxFeedContext,
  createCommanderChat,
  ensureProjectThread,
  formatUnifiedInboxFeedContext,
  getCommanderThreadMeta,
  listCommanderAgents,
  readCommanderThreadMessages,
  resolveCommanderThreadByQuery,
  resolveCommanderThreadForProject,
  resolveThreadContextUsage,
} from "../server/bot-manager";
import { buildPersonalBotSystemPrompt } from "../server/bot-tools";
import { mergeThreadFeedBlocks } from "../shared/activity-summary";
import { CommanderWaker } from "../server/commander-wake";
import { MultiHostBridge } from "../server/host-bridge";
import { ProactiveHeartbeat } from "../server/proactive-heartbeat";
import {
  BUILTIN_MEMORY_UPKEEP_ID,
  reconcileLoadedRoutines,
} from "../server/routine-scheduler";
import { RemoteWorkerMonitor } from "../server/worker-monitor";

type PaseoApi = PluginHandlerContext["paseo"];

interface FakeAgent {
  id: string;
  workspaceId: string;
  title: string;
  provider: string;
  model?: string;
  thinkingOptionId?: string;
  status: string;
  updatedAt: string;
  archivedAt: string | null;
  background?: boolean;
  labels: Record<string, string>;
}

function makeFakeMultiThreadPaseo(
  initialAgents: FakeAgent[],
  timelinesByAgent?: Record<
    string,
    Array<{ seqStart: number; timestamp?: string; item: Record<string, unknown> }>
  >,
) {
  const agents = [...initialAgents];
  let seq = 1;
  const sentByAgent: Array<{ agentId: string; prompt: string }> = [];

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_local", label: "Mac", status: "online" },
        hosts: [],
      }),
    },
    providers: {
      snapshot: async () => ({ entries: [{ provider: "pi", models: [] }] }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "wks_bot_bg",
            title: "Vesper",
            background: true,
            workspaceDirectory: path.join(os.homedir(), ".paseo", "personal-bot"),
            projectRootPath: path.join(os.homedir(), ".paseo", "personal-bot"),
          },
        ],
      }),
      ref: () => ({
        id: "wks_bot_bg",
        setTitle: async () => undefined,
        agents: {
          create: async (opts: {
            title?: string;
            config?: { provider?: string; thinkingOptionId?: string };
            labels?: Record<string, string>;
          }) => {
            const id = `thread-${seq++}`;
            const rawProv = opts.config?.provider || "pi/opus-5.5";
            const slash = rawProv.indexOf("/");
            const created: FakeAgent = {
              id,
              workspaceId: "wks_bot_bg",
              title: opts.title || "Vesper",
              provider: slash > 0 ? rawProv.slice(0, slash) : rawProv,
              model: slash > 0 ? rawProv.slice(slash + 1) : undefined,
              thinkingOptionId: opts.config?.thinkingOptionId,
              status: "idle",
              updatedAt: new Date(Date.parse("2026-12-09T11:00:00Z") + seq * 1_000).toISOString(),
              archivedAt: null,
              background: true,
              labels: { ...(opts.labels ?? {}) },
            };
            agents.push(created);
            return created;
          },
        },
      }),
      create: async () => {
        throw new Error("Should reuse existing background workspace");
      },
    },
    agents: {
      list: async () => ({
        entries: agents.map((a) => ({ agent: a })),
      }),
      ref: (id: string) => ({
        refresh: async () => ({
          agent: agents.find((a) => a.id === id) ?? null,
        }),
        archive: async () => {
          const hit = agents.find((a) => a.id === id);
          if (hit) hit.archivedAt = new Date().toISOString();
        },
        send: async (prompt: string) => {
          sentByAgent.push({ agentId: id, prompt });
        },
        timeline: {
          refetch: async () => ({ entries: timelinesByAgent?.[id] ?? [] }),
          append: async () => undefined,
        },
      }),
    },
  } as unknown as PaseoApi;

  return { paseo, agents, sentByAgent };
}

describe("Project Threads & Auto-Routing", () => {
  it("normalizes project thread keys cleanly and rejects generic folder names", () => {
    assert.equal(normalizeProjectThreadKey("hot_graphv3"), "hot_graphv3");
    assert.equal(normalizeProjectThreadKey(" #Anime_Director "), "anime_director");
    assert.equal(
      normalizeProjectThreadKey("/cfs/cfs-5bc2db4be/samtihuang/event_relation/"),
      "event_relation",
    );
    assert.equal(normalizeProjectThreadKey("General"), null);
    assert.equal(normalizeProjectThreadKey("Inbox"), null);
    assert.equal(normalizeProjectThreadKey("收件箱"), null);
    assert.equal(normalizeProjectThreadKey("prj_66f17605c479dfd9"), null);
    assert.equal(normalizeProjectThreadKey("wks_8fbec63c35ed9b3d"), null);
    assert.equal(normalizeProjectThreadKey("978477cb-1b92-4ad4-b7a7-b0e4cefdf939"), null);
    assert.equal(normalizeProjectThreadKey("/tmp"), null);
    assert.equal(normalizeProjectThreadKey("~/.paseo/personal-bot"), null);
  });

  it("deduplicates concurrent ensureProjectThread calls so parallel dispatches never spawn duplicate threads", async () => {
    const settings: PersonalBotSettings = {
      ...DEFAULT_PERSONAL_BOT_SETTINGS,
      provider: "pi/opus-5.5",
      thinkingOptionId: "medium",
    };
    const { paseo, agents } = makeFakeMultiThreadPaseo([
      {
        id: "bot-general",
        workspaceId: "wks_bot_bg",
        title: "Vesper",
        provider: "pi",
        model: "opus-5.5",
        thinkingOptionId: "medium",
        status: "idle",
        updatedAt: "2026-12-09T10:00:00Z",
        archivedAt: null,
        background: true,
        labels: { [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER },
      },
    ]);

    const [a, b] = await Promise.all([
      ensureProjectThread(paseo, settings, "concurrent_demo_proj"),
      ensureProjectThread(paseo, settings, "concurrent_demo_proj"),
    ]);
    assert.ok(a && b);
    assert.equal(a.agentId, b.agentId);
    assert.equal(
      agents.filter((ag) => ag.labels[BOT_THREAD_PROJECT_LABEL] === "concurrent_demo_proj").length,
      1,
    );

    // Manually-created custom thread with same normalized title must be reused instead of duplicating
    agents.push({
      id: "legacy-custom-newproj",
      workspaceId: "wks_bot_bg",
      title: "video_indexer",
      provider: "pi",
      model: "opus-5.5",
      status: "idle",
      updatedAt: "2026-12-10T01:00:00Z",
      archivedAt: null,
      background: true,
      labels: {
        [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
        [BOT_THREAD_KIND_LABEL]: "custom",
      },
    });
    const reused = await ensureProjectThread(paseo, settings, "video_indexer");
    assert.ok(reused);
    assert.equal(reused.agentId, "legacy-custom-newproj");
    assert.equal(reused.created, false);
  });

  it("auto-creates and reuses per-project threads without archiving General or sibling threads", async () => {
    const settings: PersonalBotSettings = {
      ...DEFAULT_PERSONAL_BOT_SETTINGS,
      provider: "pi/opus-5.5",
      thinkingOptionId: "medium",
    };
    const { paseo, agents } = makeFakeMultiThreadPaseo([
      {
        id: "bot-general",
        workspaceId: "wks_bot_bg",
        title: "Vesper",
        provider: "pi",
        model: "opus-5.5",
        thinkingOptionId: "medium",
        status: "idle",
        updatedAt: "2026-12-09T10:00:00Z",
        archivedAt: null,
        background: true,
        labels: { [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER },
      },
    ]);

    const t1 = await ensureProjectThread(paseo, settings, "hot_graphv3");
    assert.ok(t1);
    assert.equal(t1.created, true);
    assert.equal(t1.projectKey, "hot_graphv3");
    assert.equal(t1.title, "hot_graphv3");

    // Second call with path form reuses the exact same thread!
    const t1Again = await ensureProjectThread(
      paseo,
      settings,
      "/cfs/cfs-5bc2db4be/samtihuang/hot_graphv3",
    );
    assert.ok(t1Again);
    assert.equal(t1Again.created, false);
    assert.equal(t1Again.agentId, t1.agentId);

    // Create sibling project thread -> General & hot_graphv3 remain unarchived!
    const t2 = await ensureProjectThread(paseo, settings, "anime_director");
    assert.ok(t2);
    assert.equal(t2.created, true);
    assert.notEqual(t2.agentId, t1.agentId);

    const active = await listCommanderAgents(paseo);
    assert.equal(active.length, 3);
    // General is ALWAYS pinned first, followed by project threads newest-first
    assert.equal(active[0]!.id, "bot-general");
    assert.equal(getCommanderThreadMeta(active[0]!).threadKind, "general");
    assert.equal(active[1]!.id, t2.agentId);
    assert.equal(active[2]!.id, t1.agentId);

    // Resetting ONLY hot_graphv3 preserves General and anime_director and keeps project label!
    const resetRes = await createCommanderChat(paseo, settings, {
      mode: "reset",
      replaceEmptyAgentId: t1.agentId,
    });
    assert.equal(resetRes.threadKind, "project");
    assert.equal(resetRes.projectKey, "hot_graphv3");
    const activeAfterReset = await listCommanderAgents(paseo);
    assert.equal(activeAfterReset.length, 3);
    assert.ok(activeAfterReset.some((a) => a.id === "bot-general"));
    assert.ok(activeAfterReset.some((a) => a.id === t2.agentId));
    assert.ok(activeAfterReset.some((a) => a.id === resetRes.agentId));
    assert.equal(agents.find((a) => a.id === t1.agentId)?.archivedAt !== null, true);
  });

  it("auto-routes managed worker completion cards & wakes into the worker's project thread", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-thread-route-"));
    const storagePath = path.join(dir, "tracked-workers.json");
    const settings: PersonalBotSettings = {
      ...DEFAULT_PERSONAL_BOT_SETTINGS,
      provider: "pi/opus-5.5",
    };
    const { paseo, sentByAgent } = makeFakeMultiThreadPaseo([
      {
        id: "bot-general",
        workspaceId: "wks_bot_bg",
        title: "Vesper",
        provider: "pi",
        model: "opus-5.5",
        status: "idle",
        updatedAt: "2026-12-09T10:00:00Z",
        archivedAt: null,
        background: true,
        labels: {
          [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
          [BOT_THREAD_KIND_LABEL]: "general",
        },
      },
    ]);

    const cardsByBot: Array<{ botAgentId: string; card: DispatchCardData }> = [];
    const bridge = new MultiHostBridge();
    const waker = new CommanderWaker({ coalesceMs: 0 });
    const monitor = new RemoteWorkerMonitor(
      async () => settings,
      bridge,
      { send: async () => ({ delivered: true, id: "n1" }) as never },
      waker,
      {
        storagePath,
        pollIntervalMs: 60_000,
        inspectWorker: async () => ({
          hostId: "srv_dev",
          hostLabel: "VM-8-247-tencentos",
          agentId: "worker-anime-1",
          workspaceId: "wks_anime",
          cwd: "/cfs/samtihuang/anime_director",
          provider: "claude",
          model: "opus-5.5",
          title: "Fix portrait mismatch",
          labels: {},
          archivedAt: null,
          status: "idle",
          requiresAttention: false,
          attentionReason: null,
          pendingPermissions: 0,
          activeSubagentCount: 0,
          backgroundWorkCount: 0,
          updatedAt: "2026-12-09T11:15:00Z",
          recentMessages: [
            { type: "user_message", text: "Fix the 2 portrait mismatches" },
            { type: "assistant_message", text: "Fixed both portrait bindings and verified." },
          ],
        }),
        appendCard: async (_p, botAgentId, card) => {
          cardsByBot.push({ botAgentId, card });
        },
        resolveReportBotAgentId: async (p, s, entry) => {
          const routed = await resolveCommanderThreadForProject(
            p,
            s,
            entry.projectName,
            entry.botAgentId,
          );
          return routed?.agentId ?? null;
        },
      },
    );

    try {
      monitor.attachPaseo(paseo);
      // Dispatched initially from General with projectName="anime_director"
      monitor.track({
        hostId: "srv_dev",
        hostLabel: "VM-8-247-tencentos",
        workspaceId: "wks_anime",
        workspaceName: "mvp-vlm",
        projectName: "anime_director",
        agentId: "worker-anime-1",
        botAgentId: "bot-general",
        taskTitle: "Fix portrait mismatch",
        provider: "claude/opus-5.5",
        observedRunning: true,
        dispatchedPrompt: "Fix the 2 portrait mismatches",
      });

      await monitor.pollNow();

      // Auto-created anime_director project thread and routed BOTH card & wake there (NOT bot-general!)
      assert.equal(cardsByBot.length, 1);
      assert.notEqual(cardsByBot[0]!.botAgentId, "bot-general");
      assert.equal(sentByAgent.length, 1);
      assert.equal(sentByAgent[0]!.agentId, cardsByBot[0]!.botAgentId);

      const active = await listCommanderAgents(paseo);
      const animeThread = active.find((a) => a.id === cardsByBot[0]!.botAgentId);
      assert.ok(animeThread);
      assert.equal(animeThread.labels[BOT_THREAD_PROJECT_LABEL], "anime_director");
    } finally {
      monitor.dispose();
      waker.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("merges Inbox and sibling project thread feeds chronologically while tagging source threads", () => {
    const merged = mergeThreadFeedBlocks([
      {
        thread: { agentId: "bot-general", title: "Vesper", threadKind: "general", projectName: null },
        entries: [
          {
            seqStart: 1,
            timestamp: "2026-12-09T10:00:00Z",
            item: { type: "user_message", text: "Check all projects" },
          },
          {
            seqStart: 2,
            timestamp: "2026-12-09T10:00:05Z",
            item: { type: "assistant_message", text: "Everything is running." },
          },
        ],
      },
      {
        thread: {
          agentId: "bot-anime",
          title: "anime_director",
          threadKind: "project",
          projectName: "anime_director",
        },
        entries: [
          {
            seqStart: 1,
            timestamp: "2026-12-09T10:00:03Z",
            item: { type: "assistant_message", text: "Anime VLM finished." },
          },
          {
            seqStart: 2,
            timestamp: "2026-12-09T10:01:00Z",
            item: { type: "user_message", text: "Pick option A" },
          },
        ],
      },
    ]);

    assert.equal(merged.length, 4);
    assert.deepEqual(
      merged.map((b) => `${b.sourceThread?.agentId}:${b.kind}`),
      [
        "bot-general:user",
        "bot-anime:assistant",
        "bot-general:assistant",
        "bot-anime:user",
      ],
    );
    assert.equal(merged[1]!.sourceThread?.projectName, "anime_director");
    assert.ok(merged[1]!.key.startsWith("bot-anime:"));
  });

  it("upgrades legacy MEMORY-only built-in routine prompt to PROJECTS + MEMORY while keeping user schedule", () => {
    const { routines, changed } = reconcileLoadedRoutines([
      {
        id: BUILTIN_MEMORY_UPKEEP_ID,
        title: "Nightly Memory Upkeep / 记忆定期整理",
        description: "Old desc",
        prompt: "Call personal_bot_memory_read to review MEMORY.md.",
        schedule: { kind: "daily", hour: 4, minute: 15 },
        enabled: true,
        builtIn: true,
        notifyOnRun: false,
        lastRunAt: "2026-12-08T19:54:16.381Z",
        nextRunAt: "2026-12-09T20:15:00.000Z",
        lastStatus: "ok",
      },
    ]);

    assert.equal(changed, true);
    const upkeep = routines.find((r) => r.id === BUILTIN_MEMORY_UPKEEP_ID);
    assert.ok(upkeep);
    assert.equal(upkeep.enabled, true);
    assert.deepEqual(upkeep.schedule, { kind: "daily", hour: 4, minute: 15 });
    assert.equal(upkeep.lastRunAt, "2026-12-08T19:54:16.381Z");
    assert.match(upkeep.prompt, /personal_bot_projects_read/);
  });

  it("routes ProactiveHeartbeat failed workers to project threads while keeping Needs Your Call in Inbox", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-hb-threads-"));
    const projectsPath = path.join(dir, "PROJECTS.md");
    await fs.writeFile(
      projectsPath,
      "# Active Projects\n\n## Needs Your Call\n- Approve step 3 shadow run?\n",
      "utf8",
    );

    const bridge = new MultiHostBridge();
    const wakes: Array<{ botAgentId: string; prompt: string }> = [];
    let nowMs = Date.parse("2026-12-09T10:00:00Z");

    const hb = new ProactiveHeartbeat(
      async () => ({ ...DEFAULT_PERSONAL_BOT_SETTINGS, autoWakeCommander: true }),
      bridge,
      {
        statePath: path.join(dir, "heartbeat-state.json"),
        projectsBaseDir: dir,
        checkIntervalMs: 0,
        idleThresholdMs: 60 * 60 * 1000,
        now: () => nowMs,
        readHub: async () => ({
          bot: { agentId: "bot-general", status: "idle" },
          botUpdatedAtMs: Date.parse("2026-12-09T09:00:00Z"),
          workspaces: [
            {
              hostId: "srv_dev",
              hostLabel: "dev",
              id: "wks_hot",
              projectId: "proj_hot",
              projectName: "hot_graphv3",
              title: "hot_graphv3",
              directory: "/data/hot_graphv3",
              status: "active",
              agentCount: 1,
              runningCount: 0,
              attentionCount: 0,
              primaryAgentId: "worker-err-1",
              lastActivityAt: "2026-12-09T09:50:00Z",
              isStale: false,
              agents: [
                {
                  agentId: "worker-err-1",
                  title: "MySQL stress run",
                  provider: "pi/opus-5.5",
                  status: "failed",
                  updatedAt: "2026-12-09T09:50:00Z",
                  isDispatched: true,
                  isStale: false,
                },
              ],
            },
          ],
        }),
        resolveProjectBotAgentId: async (_p, _s, projectName) =>
          projectName === "hot_graphv3" ? "bot-hot-thread" : null,
        sendWakePrompt: async (_p, _s, botAgentId, prompt) => {
          wakes.push({ botAgentId, prompt });
        },
      },
    );

    try {
      hb.attachPaseo({} as PaseoApi);
      // First tick: immediately triages failed worker into bot-hot-thread; decision not yet 1h old
      const r1 = await hb.tick();
      assert.equal(r1.triggered, true);
      assert.equal(wakes.length, 1);
      assert.equal(wakes[0]!.botAgentId, "bot-hot-thread");
      assert.match(wakes[0]!.prompt, /worker-err-1/);

      // Advance 61 minutes: Needs Your Call reminder goes to Inbox (bot-general)
      nowMs += 61 * 60 * 1000;
      const r2 = await hb.tick();
      assert.equal(r2.triggered, true);
      assert.equal(wakes.length, 2);
      assert.equal(wakes[1]!.botAgentId, "bot-general");
      assert.match(wakes[1]!.prompt, /Approve step 3 shadow run/);
    } finally {
      hb.dispose();
      bridge.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reads recent messages from sibling project/inbox threads on demand for cross-project coordination", async () => {
    const now = "2026-12-10T10:00:00Z";
    const mockAgents: FakeAgent[] = [
      {
        id: "bot-inbox",
        workspaceId: "wks_bot_bg",
        title: "Vesper",
        provider: "pi",
        status: "idle",
        updatedAt: now,
        archivedAt: null,
        background: true,
        labels: {
          [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
          [BOT_THREAD_KIND_LABEL]: "general",
        },
      },
      {
        id: "bot-anime",
        workspaceId: "wks_bot_bg",
        title: "anime_director",
        provider: "pi",
        status: "idle",
        updatedAt: now,
        archivedAt: null,
        background: true,
        labels: {
          [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
          [BOT_THREAD_KIND_LABEL]: "project",
          [BOT_THREAD_PROJECT_LABEL]: "anime_director",
        },
      },
    ];

    const timelines: Record<string, Array<{ seqStart: number; item: Record<string, unknown> }>> = {
      "bot-anime": [
        { seqStart: 1, item: { type: "user_message", text: "检查 09.1 迁移状态" } },
        { seqStart: 2, item: { type: "tool_call", name: "personal_bot_inspect_worker" } },
        {
          seqStart: 3,
          item: {
            type: "assistant_message",
            text: "25/32 部已无损迁至 runtime/2026.12.10.1，剩余 6 部排空中。",
          },
        },
      ],
    };

    const fakePaseo = {
      agents: {
        list: async () => ({ entries: mockAgents.map((agent) => ({ agent })) }),
        ref: (agentId: string) => ({
          timeline: {
            refetch: async () => ({
              entries: timelines[agentId] ?? [],
            }),
          },
        }),
      },
    } as unknown as PaseoApi;

    const byProject = await readCommanderThreadMessages(fakePaseo, {
      threadQuery: "#anime_director",
    });
    assert.equal(byProject.ok, true);
    if (byProject.ok) {
      assert.equal(byProject.thread.agentId, "bot-anime");
      assert.equal(byProject.messages.length, 2);
      assert.equal(byProject.messages[0]!.role, "user");
      assert.equal(byProject.messages[1]!.role, "assistant");
      assert.match(byProject.messages[1]!.text, /runtime\/2026\.12\.10\.1/);
    }

    const byInboxAlias = await readCommanderThreadMessages(fakePaseo, {
      threadQuery: "收件箱",
    });
    assert.equal(byInboxAlias.ok, true);
    if (byInboxAlias.ok) {
      assert.equal(byInboxAlias.thread.agentId, "bot-inbox");
    }

    // Cross-thread resolution helper resolves #project names for mark_decisions_read too
    const resolvedAnime = await resolveCommanderThreadByQuery(fakePaseo, "#anime_director");
    assert.equal(resolvedAnime?.id, "bot-anime");

    const missing = await readCommanderThreadMessages(fakePaseo, {
      threadQuery: "nonexistent_proj",
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.availableThreads.length, 2);
    }

    const prompt = buildPersonalBotSystemPrompt(DEFAULT_PERSONAL_BOT_SETTINGS);
    assert.match(prompt, /personal_bot_thread_read/);
    assert.match(prompt, /Cross-thread from Inbox/);
  });

  it("resolves live context usage and falls back to Pi session JSONL tail (both filename and header id)", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pb-pi-usage-"));
    try {
      const botCwd = "/tmp/fake-vesper-bot";
      const sessionDir = path.join(tmpRoot, "--tmp-fake-vesper-bot--");
      await fs.mkdir(sessionDir, { recursive: true });

      // Direct filename match
      await fs.writeFile(
        path.join(sessionDir, "2026-12-09T08-00-47-901Z_sess-direct.jsonl"),
        [
          JSON.stringify({ type: "session", version: 3, id: "sess-direct", cwd: botCwd }),
          JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
          JSON.stringify({
            type: "message",
            message: {
              role: "assistant",
              usage: { input: 3000, output: 500, cacheRead: 74112, totalTokens: 77612 },
            },
          }),
        ].join("\n") + "\n",
      );

      // Grafted/migrated file whose header `id` differs from filename suffix
      await fs.writeFile(
        path.join(sessionDir, "2026-12-09T11-53-35-216Z_old-file-id.jsonl"),
        [
          JSON.stringify({ type: "session", version: 3, id: "sess-grafted", cwd: botCwd }),
          JSON.stringify({
            type: "message",
            message: {
              role: "assistant",
              usage: { input: 3916, output: 538, cacheRead: 322019, cacheWrite: 0 },
            },
          }),
        ].join("\n") + "\n",
      );

      const modelMax = new Map<string, number>([["pi::magpie/group/neon", 400_000]]);

      // 1. Live Paseo lastUsage takes precedence
      const liveUsage = await resolveThreadContextUsage(
        {
          provider: "pi",
          model: "magpie/group/neon",
          cwd: botCwd,
          runtimeInfo: { sessionId: "sess-direct", model: "magpie/group/neon" },
          lastUsage: {
            contextWindowUsedTokens: 336_473,
            contextWindowMaxTokens: 400_000,
            totalCostUsd: 12.34,
          },
        },
        modelMax,
        tmpRoot,
      );
      assert.ok(liveUsage);
      assert.equal(liveUsage.source, "live");
      assert.equal(liveUsage.usedTokens, 336_473);
      assert.equal(liveUsage.maxTokens, 400_000);
      assert.equal(liveUsage.percentage, 84);
      assert.equal(liveUsage.totalCostUsd, 12.34);

      // 2. Migrated/hibernated Pi thread without live lastUsage falls back to direct JSONL tail
      const directFallback = await resolveThreadContextUsage(
        {
          provider: "pi",
          model: "magpie/group/neon",
          cwd: botCwd,
          runtimeInfo: { sessionId: "sess-direct", model: "magpie/group/neon" },
          lastUsage: undefined,
        },
        modelMax,
        tmpRoot,
      );
      assert.ok(directFallback);
      assert.equal(directFallback.source, "session");
      assert.equal(directFallback.usedTokens, 77_612);
      assert.equal(directFallback.maxTokens, 400_000);
      assert.equal(directFallback.percentage, 19);

      // 3. Grafted Pi session falls back via line-1 header id match
      const graftedFallback = await resolveThreadContextUsage(
        {
          provider: "pi",
          model: "magpie/group/neon",
          cwd: botCwd,
          runtimeInfo: { sessionId: "sess-grafted", model: "magpie/group/neon" },
          lastUsage: undefined,
        },
        modelMax,
        tmpRoot,
      );
      assert.ok(graftedFallback);
      assert.equal(graftedFallback.source, "session");
      assert.equal(graftedFallback.usedTokens, 326_473);
      assert.equal(graftedFallback.maxTokens, 400_000);
      assert.equal(graftedFallback.percentage, 82);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("builds bounded Unified Inbox recent sibling feed context (skipping stale threads and silent archive sweeps)", async () => {
    const nowMs = Date.parse("2026-12-16T04:05:00.000Z");
    const { paseo } = makeFakeMultiThreadPaseo(
      [
        {
          id: "bot-general",
          workspaceId: "wks_bot_bg",
          title: "Vesper",
          provider: "pi",
          model: "magpie/group/hydrogen",
          status: "idle",
          archivedAt: null,
          updatedAt: new Date(nowMs - 60_000).toISOString(),
          labels: {
            [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
            [BOT_THREAD_KIND_LABEL]: "general",
          },
        },
        {
          id: "thread-da",
          workspaceId: "wks_bot_bg",
          title: "director_artifact",
          provider: "pi",
          model: "magpie/group/hydrogen",
          status: "idle",
          archivedAt: null,
          updatedAt: new Date(nowMs - 2 * 60_000).toISOString(),
          labels: {
            [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
            [BOT_THREAD_KIND_LABEL]: "project",
            [BOT_THREAD_PROJECT_LABEL]: "director_artifact",
          },
        },
        {
          id: "thread-ad",
          workspaceId: "wks_bot_bg",
          title: "anime_director",
          provider: "pi",
          model: "magpie/group/hydrogen",
          status: "idle",
          archivedAt: null,
          updatedAt: new Date(nowMs - 40 * 60_000).toISOString(),
          labels: {
            [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
            [BOT_THREAD_KIND_LABEL]: "project",
            [BOT_THREAD_PROJECT_LABEL]: "anime_director",
          },
        },
        {
          id: "thread-stale",
          workspaceId: "wks_bot_bg",
          title: "old_project",
          provider: "pi",
          model: "magpie/group/hydrogen",
          status: "idle",
          archivedAt: null,
          updatedAt: new Date(nowMs - 10 * 3_600_000).toISOString(),
          labels: {
            [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
            [BOT_THREAD_KIND_LABEL]: "project",
            [BOT_THREAD_PROJECT_LABEL]: "old_project",
          },
        },
      ],
      {
        "thread-da": [
          {
            seqStart: 1,
            timestamp: new Date(nowMs - 2 * 60_000).toISOString(),
            item: {
              type: "assistant_message",
              text: "已在 VM-8-247-tencentos 独立拉起隔离预览服务（pid=2864333，端口 8797）。",
            },
          },
          {
            seqStart: 2,
            timestamp: new Date(nowMs - 60_000).toISOString(),
            item: {
              type: "user_message",
              text: "[Proactive Chief-of-Staff Heartbeat · Tiered Autonomy]\n\nCompleted Vesper Worker Sessions Eligible for Autonomous Archive Review (>2h idle):",
            },
          },
          {
            seqStart: 3,
            timestamp: new Date(nowMs - 55_000).toISOString(),
            item: {
              type: "assistant_message",
              text: "例行延迟归档审查：无安全归档项。",
            },
          },
        ],
        "thread-ad": [
          {
            seqStart: 1,
            timestamp: new Date(nowMs - 40 * 60_000).toISOString(),
            item: {
              type: "assistant_message",
              text: "FaceService 定向回刷驱动 PID 311331 已完成 236/395。",
            },
          },
        ],
        "thread-stale": [
          {
            seqStart: 1,
            timestamp: new Date(nowMs - 10 * 3_600_000).toISOString(),
            item: {
              type: "assistant_message",
              text: "10 小时前的旧项目消息，不应出现在收件箱最近动态里。",
            },
          },
        ],
      },
    );

    const ctx = await buildUnifiedInboxFeedContext(paseo, "bot-general", nowMs);
    assert.ok(ctx);
    assert.match(ctx, /<!-- vesper-inbox-feed-context:start -->/);
    assert.match(ctx, /<!-- vesper-inbox-feed-context:end -->/);
    assert.match(ctx, /1\. #director_artifact \(2m ago · thread="director_artifact"\): 已在 VM-8-247-tencentos 独立拉起隔离预览服务/);
    assert.doesNotMatch(ctx, /例行延迟归档审查/, "silent archive-sweep replies must be skipped");
    assert.match(ctx, /2\. #anime_director \(40m ago · thread="anime_director"\): FaceService 定向回刷驱动/);
    assert.doesNotMatch(ctx, /old_project/, "threads older than 6h must be excluded");
    assert.match(ctx, /personal_bot_thread_read/);

    // Empty list produces null
    assert.equal(formatUnifiedInboxFeedContext([], nowMs), null);
  });
});
