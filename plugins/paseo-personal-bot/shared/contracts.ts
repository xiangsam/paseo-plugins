import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const BOT_ROLE_LABEL = "paseo-personal-bot.role";
export const BOT_ROLE_COMMANDER = "commander";
export const BOT_DISPATCHED_BY_LABEL = "paseo-personal-bot.dispatched-by";
export const BOT_TASK_TITLE_LABEL = "paseo-personal-bot.task-title";

export const PERSONAL_BOT_CARD_KIND = "personal-bot-dispatch-card";
export const PERSONAL_BOT_HUB_SCREEN_ID = "personal-bot-hub";

export const DispatchCardStatusSchema = z.enum([
  "running",
  "idle",
  "needs_input",
  "completed",
  "failed",
  "archived",
]);
export type DispatchCardStatus = z.infer<typeof DispatchCardStatusSchema>;

export const DispatchCardDataSchema = z.object({
  taskTitle: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  agentId: z.string(),
  status: DispatchCardStatusSchema,
  summary: z.string().optional(),
  provider: z.string().optional(),
});
export type DispatchCardData = z.infer<typeof DispatchCardDataSchema>;

export const personalBotSettingsSchema = z.object({
  botName: z.string().default("Personal Bot"),
  provider: z.string().default(""),
  workerProvider: z.string().default(""),
  botDirectory: z.string().default(""),
  autoReportWorkers: z.boolean().default(true),
  notifyOnWorkerEvent: z.boolean().default(true),
  staleWorkspaceHours: z.number().int().min(1).max(720).default(24),
  customInstructions: z.string().default(""),
});

export type PersonalBotSettings = z.infer<typeof personalBotSettingsSchema>;

export const DEFAULT_PERSONAL_BOT_SETTINGS: PersonalBotSettings = {
  botName: "Personal Bot",
  provider: "",
  workerProvider: "",
  botDirectory: "",
  autoReportWorkers: true,
  notifyOnWorkerEvent: true,
  staleWorkspaceHours: 24,
  customInstructions: "",
};

export const personalBotSettings = defineSettings({
  id: "personal-bot-settings",
  scope: "host",
  version: 1,
  schema: personalBotSettingsSchema,
});

export const HubWorkspaceItemSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  title: z.string(),
  directory: z.string(),
  status: z.string(),
  agentCount: z.number(),
  runningCount: z.number(),
  attentionCount: z.number(),
  primaryAgentId: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  isStale: z.boolean(),
});
export type HubWorkspaceItem = z.infer<typeof HubWorkspaceItemSchema>;

export const HubWorkerItemSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  taskTitle: z.string(),
  provider: z.string(),
  status: DispatchCardStatusSchema,
  updatedAt: z.string(),
});
export type HubWorkerItem = z.infer<typeof HubWorkerItemSchema>;

export const HubProjectItemSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  rootPath: z.string(),
});
export type HubProjectItem = z.infer<typeof HubProjectItemSchema>;

export const getHubStateRpc = defineRpc({
  name: "personal-bot.get-hub-state",
  input: z.object({}),
  output: z.object({
    bot: z
      .object({
        workspaceId: z.string(),
        agentId: z.string(),
        status: z.string(),
        provider: z.string(),
        title: z.string(),
      })
      .nullable(),
    summary: z.object({
      running: z.number(),
      attention: z.number(),
      idle: z.number(),
      stale: z.number(),
      totalWorkspaces: z.number(),
      totalAgents: z.number(),
    }),
    dispatchedWorkers: z.array(HubWorkerItemSchema),
    workspaces: z.array(HubWorkspaceItemSchema),
    projects: z.array(HubProjectItemSchema),
    availableProviders: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
      }),
    ),
  }),
});

export const ensureBotRpc = defineRpc({
  name: "personal-bot.ensure-bot",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    workspaceId: z.string().optional(),
    agentId: z.string().optional(),
    created: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const sendToBotRpc = defineRpc({
  name: "personal-bot.send-prompt",
  input: z.object({
    prompt: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    workspaceId: z.string().optional(),
    agentId: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const archiveWorkspaceRpc = defineRpc({
  name: "personal-bot.archive-workspace",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});
