import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { PersonalBotSettings } from "../shared/contracts";
import {
  approveWorkerAcrossHosts,
  archiveAgentAcrossHosts,
  archiveWorkspaceAcrossHosts,
  buildMultiHostHubState,
  dispatchWorkerAcrossHosts,
  inspectWorkerAcrossHosts,
  messageWorkerAcrossHosts,
} from "./bot-manager";
import type { MultiHostBridge } from "./host-bridge";
import { appendMemory, readMemory, writeMemory } from "./memory-store";
import type { RemoteWorkerMonitor } from "./worker-monitor";

export function buildPersonalBotSystemPrompt(
  settings: PersonalBotSettings,
  memoryContent?: string,
  handoffContext?: string,
): string {
  const base = [
    `You are "${settings.botName || "Personal Bot"}", the user's single persistent personal engineering commander across ALL connected Paseo hosts.`,
    "Your job is to orchestrate the full lifecycle of workspaces and worker agent sessions across every host (local Mac, remote dev machines, etc.):",
    "1. Always inspect all connected hosts, projects, workspaces, and active workers with `personal_bot_overview` first before guessing paths or host names.",
    "2. Do NOT edit project source code blindly from your own home folder. Dispatch a dedicated worker agent with `personal_bot_dispatch` — pass `workspaceId` to work inside an existing workspace, or pass `project` (and optional `host`) to target a repo. Leverage Paseo's native git worktree isolation (`isolation: 'worktree'`, optional `baseBranch` / `branchName`) whenever launching parallel coding tasks on the same repository, high-risk refactors, or clean-branch changes so workers never collide on files or branches (in `isolation: 'auto'`, parallel non-low-risk dispatches onto a busy main checkout automatically spin up an isolated Paseo worktree). Use `isolation: 'directory'` for read-only analysis or when explicitly editing the main checkout. Once a worktree task is merged/done, offer to clean it up with `personal_bot_archive_workspace`.",
    "3. Manage the full worker lifecycle across all hosts: check progress with `personal_bot_inspect_worker`, send follow-up steering instructions with `personal_bot_message_worker`, archive finished agent sessions with `personal_bot_archive_agent`, and archive stale/completed workspaces with `personal_bot_archive_workspace` (confirm before archiving workspaces with active work). Dispatched workers on both local and remote hosts are automatically monitored and wake you up with `[Worker Event · Auto-Report]` messages when they complete, fail, or wait for approval.",
    "4. Maintain cross-session persistent memory in `~/.paseo/personal-bot/MEMORY.md` using `personal_bot_memory_read` and `personal_bot_memory_update`. Save durable project aliases, host mappings, user preferences, and active multi-step goals so new chats never lose context; prune completed clutter to keep memory crisp.",
    "5. Keep replies crisp, high-signal, and explicitly name the target host and workspace in your updates.",
  ];
  const senseGuard = settings.senseGuard ?? "balanced";
  if (senseGuard !== "off") {
    base.push(
      "",
      "Lightweight Sense-Preservation Rules (seamless, zero nagging, never add bureaucracy):",
      "- Low-risk routine work (status checks, log reads, cleanup, clear well-scoped tasks): set riskLevel='low' and execute immediately with zero extra questions or boilerplate.",
      "- Medium/high-risk work (architecture changes, prod deploys, core business logic, breaking refactors): set riskLevel='medium' or 'high' and pass a brief verificationCriteria to personal_bot_dispatch. Only ask 1–2 ultra-short clarifying questions BEFORE dispatching if genuine ambiguity would cause the worker to silently guess wrong.",
      "- Never rubber-stamp 'looks done': distinguish what concrete checks actually proved vs. any important gap/assumption, in tight bullets (skip empty sections).",
      "- Quiet WIP awareness: if 4+ dispatched workers are already waiting for user review/attention, add a single-line heads-up before opening more parallel work — never block the user.",
    );
    if (senseGuard === "strict") {
      base.push(
        "- Strict mode active: for high-risk deliverables, add 1–2 brief sanity-check questions at the end of your summary so the user confirms the key decision before shipping, and offer a second-model blind-spot counter-check when tradeoffs are contentious.",
      );
    }
  }
  if (memoryContent?.trim()) {
    base.push(
      "",
      "--- Persistent Cross-Session Memory (MEMORY.md) ---",
      memoryContent.trim(),
      "--- End of Memory ---",
    );
  }
  if (handoffContext?.trim()) {
    base.push(
      "",
      "--- Recent Conversation Handoff (user just switched model/provider mid-conversation; continue seamlessly) ---",
      handoffContext.trim(),
      "--- End of Handoff ---",
    );
  }
  if (settings.customInstructions.trim()) {
    base.push("", "User custom instructions:", settings.customInstructions.trim());
  }
  return base.join("\n");
}

export function createPersonalBotTools(
  readSettings: () => Promise<PersonalBotSettings>,
  bridge: MultiHostBridge,
  workerMonitor?: RemoteWorkerMonitor,
): AgentToolDefinition[] {
  const overviewTool = defineAgentTool({
    name: "personal_bot_overview",
    title: "Inspect all hosts, workspaces, and agents",
    description:
      "Returns a live multi-host overview across ALL connected Paseo hosts (local + remote), including hosts, projects, active/stale workspaces, running/attention counts, and dispatched workers.",
    input: z.object({}),
    async execute(_input, { paseo }) {
      const settings = await readSettings();
      const hub = await buildMultiHostHubState(paseo, bridge, settings);
      return {
        text: JSON.stringify(
          {
            hosts: hub.hosts,
            summary: hub.summary,
            projects: hub.projects,
            workspaces: hub.workspaces,
            dispatchedWorkers: hub.dispatchedWorkers,
          },
          null,
          2,
        ),
      };
    },
  });

  const dispatchTool = defineAgentTool({
    name: "personal_bot_dispatch",
    title: "Dispatch a worker agent on any host",
    description:
      "Creates and starts a dedicated worker agent inside an existing workspace (via workspaceId) or opens/creates a project workspace (via project) on any local or remote host, inserts a live status card into your conversation, and automatically monitors & reports its completion/failure/approvals.",
    input: z.object({
      host: z
        .string()
        .optional()
        .describe(
          "Optional host serverId or label (from personal_bot_overview). Omit to auto-match by workspaceId/project or default to local host.",
        ),
      workspaceId: z
        .string()
        .optional()
        .describe(
          "Optional existing workspaceId (from personal_bot_overview) to spawn the worker directly inside that workspace instead of opening a new one.",
        ),
      project: z
        .string()
        .optional()
        .describe(
          "Project ID, project displayName, or absolute directory path on the target host (required when workspaceId is not provided).",
        ),
      taskTitle: z
        .string()
        .min(1)
        .max(100)
        .describe("Short human-readable task title shown on the inline status card"),
      prompt: z
        .string()
        .min(1)
        .describe("Clear, self-contained instructions for the worker agent"),
      provider: z
        .string()
        .optional()
        .describe("Optional provider/model override (defaults to configured workerProvider)"),
      modeId: z
        .string()
        .optional()
        .describe("Optional provider permission modeId override (defaults to configured workerPermissionMode, e.g. auto-approve / bypassPermissions / full-access)"),
      riskLevel: z
        .enum(["low", "medium", "high"])
        .optional()
        .describe("Task risk tier: 'low' for routine checks/cleanup (zero ceremony), 'medium' for normal code changes, 'high' for architecture/prod deploys"),
      verificationCriteria: z
        .string()
        .optional()
        .describe("Optional concise tangible finish line (e.g. 'npm test passes and /api/health returns 200') passed to the worker"),
      isolation: z
        .enum(["auto", "worktree", "directory"])
        .optional()
        .describe(
          "Workspace isolation when targeting a project (ignored when workspaceId is given): 'worktree' creates an isolated Paseo git worktree + branch for parallel dev; 'directory' opens the main checkout; 'auto' (default) automatically creates a worktree if branchName/baseBranch is provided or another active worker is already busy on the main checkout.",
        ),
      worktreeAction: z
        .enum(["branch-off", "checkout"])
        .optional()
        .describe("Worktree git action: 'branch-off' (default, creates a new branch from baseBranch) or 'checkout' (checks out an existing branch/ref)."),
      baseBranch: z
        .string()
        .optional()
        .describe("Optional base git ref/branch to branch off from when creating a worktree (e.g. 'main' or 'origin/main')."),
      branchName: z
        .string()
        .optional()
        .describe("Optional branch name for the new worktree (or existing branch/ref when worktreeAction='checkout')."),
    }),
    async execute(input, { agent, paseo }) {
      if (!input.workspaceId?.trim() && !input.project?.trim()) {
        throw new Error("Provide either workspaceId or project.");
      }
      const settings = await readSettings();
      const result = await dispatchWorkerAcrossHosts({
        paseo,
        bridge,
        settings,
        botAgentId: agent.id,
        hostQuery: input.host,
        workspaceId: input.workspaceId,
        projectPathOrId: input.project,
        taskTitle: input.taskTitle,
        prompt: input.prompt,
        riskLevel: input.riskLevel,
        verificationCriteria: input.verificationCriteria,
        isolation: input.isolation,
        worktreeAction: input.worktreeAction,
        baseBranch: input.baseBranch,
        branchName: input.branchName,
        providerOverride: input.provider,
        modeIdOverride: input.modeId,
        onRemoteDispatched: (w) => workerMonitor?.track(w),
      });
      return {
        text: JSON.stringify(
          {
            dispatched: true,
            hostId: result.hostId,
            hostLabel: result.hostLabel,
            workspaceId: result.workspaceId,
            workspaceName: result.workspaceName,
            workspaceDirectory: result.workspaceDirectory,
            worktreeCreated: Boolean(result.worktreeCreated),
            branchName: result.branchName,
            workerAgentId: result.agentId,
            provider: result.provider,
          },
          null,
          2,
        ),
      };
    },
  });

  const inspectWorkerTool = defineAgentTool({
    name: "personal_bot_inspect_worker",
    title: "Inspect a worker agent on any host",
    description:
      "Reads a worker agent's current lifecycle state, pending permissions, and latest messages (default up to 8,000 chars for the latest reply; pass fullText: true or maxChars up to 32,000 for complete long plans/reports).",
    input: z.object({
      host: z
        .string()
        .optional()
        .describe("Optional host serverId or label; omit to search across all online hosts"),
      agentId: z.string().min(1).describe("Worker agent ID"),
      maxChars: z
        .number()
        .int()
        .min(400)
        .max(32_000)
        .optional()
        .describe("Max characters to return for the latest worker message (default 8000, max 32000)"),
      fullText: z
        .boolean()
        .optional()
        .describe("Set true to read up to 32,000 chars of the latest worker message without truncating long plans"),
      messageLimit: z
        .number()
        .int()
        .min(2)
        .max(30)
        .optional()
        .describe("Number of tail timeline entries to inspect (default 8)"),
    }),
    async execute({ host, agentId, maxChars, fullText, messageLimit }, { paseo }) {
      const detail = await inspectWorkerAcrossHosts(paseo, bridge, {
        hostQuery: host,
        agentId,
        maxChars,
        fullText,
        messageLimit,
      });
      if (!detail) {
        return { isError: true, text: `Worker agent "${agentId}" not found on any online host.` };
      }
      return { text: JSON.stringify(detail, null, 2) };
    },
  });

  const messageWorkerTool = defineAgentTool({
    name: "personal_bot_message_worker",
    title: "Send follow-up prompt to a worker agent on any host",
    description:
      "Sends a follow-up prompt or steering instruction to an existing worker agent on the specified host.",
    input: z.object({
      host: z
        .string()
        .optional()
        .describe("Host serverId or label where the agent lives (omit for local host)"),
      agentId: z.string().min(1).describe("Target worker agent ID"),
      prompt: z.string().min(1).describe("Follow-up instructions to send"),
    }),
    async execute({ host, agentId, prompt }, { paseo }) {
      const res = await messageWorkerAcrossHosts(paseo, bridge, {
        hostQuery: host,
        agentId,
        prompt,
      });
      if (!res.ok) {
        return { isError: true, text: res.error ?? "Failed to message worker agent." };
      }
      return { text: JSON.stringify({ sent: true, hostId: res.hostId, hostLabel: res.hostLabel, agentId }) };
    },
  });

  const archiveAgentTool = defineAgentTool({
    name: "personal_bot_archive_agent",
    title: "Archive a finished agent session on any host",
    description: "Archives a completed or unneeded agent session on the target host.",
    input: z.object({
      host: z.string().optional().describe("Host serverId or label (omit for local host)"),
      agentId: z.string().min(1).describe("Agent ID to archive"),
    }),
    async execute({ host, agentId }, { paseo }) {
      const res = await archiveAgentAcrossHosts(paseo, bridge, {
        hostQuery: host,
        agentId,
      });
      if (!res.ok) {
        return { isError: true, text: res.error ?? "Failed to archive agent." };
      }
      return { text: JSON.stringify({ archived: true, hostId: res.hostId, hostLabel: res.hostLabel, agentId }) };
    },
  });

  const archiveWorkspaceTool = defineAgentTool({
    name: "personal_bot_archive_workspace",
    title: "Archive a workspace on any host",
    description: "Archives a finished or stale workspace by its workspaceId on the target host.",
    input: z.object({
      host: z.string().optional().describe("Host serverId or label (omit for local host)"),
      workspaceId: z.string().min(1).describe("Workspace ID to archive"),
    }),
    async execute({ host, workspaceId }, { paseo }) {
      const res = await archiveWorkspaceAcrossHosts(paseo, bridge, {
        hostQuery: host,
        workspaceId,
      });
      if (!res.ok) {
        return { isError: true, text: `Failed to archive workspace: ${res.error}` };
      }
      return {
        text: JSON.stringify({
          archived: true,
          hostId: res.hostId,
          hostLabel: res.hostLabel,
          workspaceId,
          archivedAt: res.archivedAt,
        }),
      };
    },
  });

  const approveWorkerTool = defineAgentTool({
    name: "personal_bot_approve_worker",
    title: "Approve or deny pending worker permissions",
    description:
      "Approves or denies pending permission prompts on a dispatched worker agent on any local or remote host.",
    input: z.object({
      host: z.string().optional().describe("Host serverId or label where the worker lives"),
      agentId: z.string().min(1).describe("Worker agent ID waiting for permission"),
      allow: z.boolean().default(true).describe("true to approve pending permissions, false to deny"),
      message: z.string().optional().describe("Optional denial reason when allow=false"),
    }),
    async execute(input, { paseo }) {
      const res = await approveWorkerAcrossHosts(paseo, bridge, {
        hostQuery: input.host,
        agentId: input.agentId,
        allow: input.allow,
        message: input.message,
      });
      return { text: JSON.stringify(res, null, 2) };
    },
  });

  const memoryReadTool = defineAgentTool({
    name: "personal_bot_memory_read",
    title: "Read persistent cross-session MEMORY.md",
    description:
      "Reads Personal Bot's persistent cross-session memory file (~/.paseo/personal-bot/MEMORY.md) containing durable project aliases, host preferences, and ongoing milestones.",
    input: z.object({}),
    async execute() {
      const snap = await readMemory();
      return {
        text: JSON.stringify(snap, null, 2),
      };
    },
  });

  const memoryUpdateTool = defineAgentTool({
    name: "personal_bot_memory_update",
    title: "Update persistent cross-session MEMORY.md",
    description:
      "Persists durable facts into ~/.paseo/personal-bot/MEMORY.md across chats. Use mode='append' to add a dated bullet under a section (e.g. 'Projects & Hosts', 'Preferences', 'Active Goals & Milestones'), or mode='replace' to rewrite/prune the full Markdown cleanly.",
    input: z.object({
      mode: z.enum(["append", "replace"]).default("append"),
      content: z.string().min(1).describe("Bullet text to append or full Markdown content to replace"),
      section: z
        .string()
        .optional()
        .describe("Optional ## heading name when mode='append' (e.g. 'Active Goals & Milestones')"),
    }),
    async execute(input) {
      const snap =
        input.mode === "replace"
          ? await writeMemory(input.content)
          : await appendMemory(input.content, input.section);
      return {
        text: JSON.stringify(
          {
            saved: true,
            mode: input.mode,
            charCount: snap.charCount,
            updatedAt: snap.updatedAt,
            filePath: snap.filePath,
          },
          null,
          2,
        ),
      };
    },
  });

  return [
    overviewTool,
    dispatchTool,
    inspectWorkerTool,
    messageWorkerTool,
    approveWorkerTool,
    archiveAgentTool,
    archiveWorkspaceTool,
    memoryReadTool,
    memoryUpdateTool,
  ];
}
