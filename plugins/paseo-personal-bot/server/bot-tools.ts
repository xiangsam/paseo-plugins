import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { PersonalBotSettings } from "../shared/contracts";
import { buildHubState, dispatchWorkerTask } from "./bot-manager";

export function buildPersonalBotSystemPrompt(settings: PersonalBotSettings): string {
  const base = [
    `You are "${settings.botName || "Personal Bot"}", the user's persistent personal engineering commander inside Paseo.`,
    "Your job is to manage the lifecycle of all workspaces and worker agent sessions across the user's projects — just like Alma's Personal Bot:",
    "1. Do NOT guess or edit project source code blindly from your own home folder. When the user asks to investigate, fix, build, or review something in a project, inspect available projects/workspaces with `personal_bot_overview` and dispatch a dedicated worker agent into the right project workspace with `personal_bot_dispatch`.",
    "2. Keep your replies crisp, natural, and high-signal: tell the user what worker you dispatched, what it will verify first, and what the current workspace lifecycle status is.",
    "3. Proactively help keep workspaces clean: identify idle/stale workspaces when asked, summarize completed workers via `personal_bot_inspect_worker`, and archive finished workspaces via `personal_bot_archive_workspace` once confirmed or requested.",
    "4. If the user asks for recurring routines (daily check-ins, PR/build sweeps, periodic cleanup), use Paseo's built-in schedule/heartbeat tools if available or outline the exact routine.",
  ];
  if (settings.customInstructions.trim()) {
    base.push("", "User custom instructions:", settings.customInstructions.trim());
  }
  return base.join("\n");
}

export function createPersonalBotTools(
  readSettings: () => Promise<PersonalBotSettings>,
): AgentToolDefinition[] {
  const overviewTool = defineAgentTool({
    name: "personal_bot_overview",
    title: "Inspect all workspaces and agents",
    description:
      "Returns a live overview of all registered projects, active workspaces, running/idle/attention/stale counts, and recently dispatched worker agents on this Paseo host.",
    input: z.object({}),
    async execute(_input, { paseo }) {
      const settings = await readSettings();
      const hub = await buildHubState(paseo, settings);
      return {
        text: JSON.stringify(
          {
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
    title: "Dispatch a worker agent into a project workspace",
    description:
      "Opens or creates a workspace for the given project (by project ID, project name, or directory path), starts a dedicated worker agent with the task prompt, and inserts a live clickable status card into your conversation.",
    input: z.object({
      project: z
        .string()
        .min(1)
        .describe("Project ID, project displayName (from personal_bot_overview), or absolute directory path"),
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
    }),
    async execute(input, { agent, paseo }) {
      const settings = await readSettings();
      const result = await dispatchWorkerTask({
        paseo,
        settings,
        botAgentId: agent.id,
        projectPathOrId: input.project,
        taskTitle: input.taskTitle,
        prompt: input.prompt,
        providerOverride: input.provider,
      });
      return {
        text: JSON.stringify(
          {
            dispatched: true,
            workspaceId: result.workspaceId,
            workspaceName: result.workspaceName,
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
    title: "Inspect a worker agent's status and latest output",
    description:
      "Reads a worker agent's current lifecycle state, pending permissions, and latest assistant message.",
    input: z.object({
      agentId: z.string().min(1).describe("Worker agent ID"),
    }),
    async execute({ agentId }, { paseo }) {
      const handle = paseo.agents.ref(agentId);
      const refreshed = await handle.refresh();
      if (!refreshed?.agent) {
        return { isError: true, text: `Worker agent "${agentId}" not found.` };
      }
      const tail = await handle.timeline.refetch({ direction: "tail", limit: 6 }).catch(() => null);
      const lastMessages = (tail?.entries ?? [])
        .filter((e) => e.item.type === "assistant_message" || e.item.type === "user_message")
        .map((e) => ({
          type: e.item.type,
          text:
            "text" in e.item && typeof e.item.text === "string"
              ? e.item.text.slice(0, 600)
              : "",
        }));

      return {
        text: JSON.stringify(
          {
            agentId: refreshed.agent.id,
            title: refreshed.agent.title,
            status: refreshed.agent.status,
            requiresAttention: refreshed.agent.requiresAttention,
            attentionReason: refreshed.agent.attentionReason,
            pendingPermissions: refreshed.agent.pendingPermissions?.length ?? 0,
            updatedAt: refreshed.agent.updatedAt,
            recentMessages: lastMessages,
          },
          null,
          2,
        ),
      };
    },
  });

  const archiveWorkspaceTool = defineAgentTool({
    name: "personal_bot_archive_workspace",
    title: "Archive a workspace",
    description: "Archives a finished or stale workspace by its workspaceId.",
    input: z.object({
      workspaceId: z.string().min(1).describe("Workspace ID to archive"),
    }),
    async execute({ workspaceId }, { paseo }) {
      const res = await paseo.workspaces.archive(workspaceId);
      if (res.error) {
        return { isError: true, text: `Failed to archive workspace: ${res.error}` };
      }
      return {
        text: JSON.stringify({ archived: true, workspaceId, archivedAt: res.archivedAt }),
      };
    },
  });

  return [overviewTool, dispatchTool, inspectWorkerTool, archiveWorkspaceTool];
}
