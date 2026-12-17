import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const BOT_ROLE_LABEL = "paseo-personal-bot.role";
export const BOT_ROLE_COMMANDER = "commander";
export const BOT_ROLE_HOUSEKEEPER = "housekeeper";
export const BOT_DISPATCHED_BY_LABEL = "paseo-personal-bot.dispatched-by";
export const BOT_TASK_TITLE_LABEL = "paseo-personal-bot.task-title";
export const BOT_RISK_LEVEL_LABEL = "paseo-personal-bot.risk-level";
export const BOT_HANDOFF_ID_LABEL = "paseo-personal-bot.handoff-id";
export const BOT_THREAD_PROJECT_LABEL = "paseo-personal-bot.thread-project";
export const BOT_THREAD_KIND_LABEL = "paseo-personal-bot.thread-kind";
export const PASEO_PARENT_AGENT_LABEL = "paseo.parent-agent-id";
export const PERSONAL_BOT_CARD_KIND = "personal-bot-dispatch-card";
export const PERSONAL_BOT_HUB_SCREEN_ID = "personal-bot-hub";

/**
 * Returns the parent agent ID when an agent is a delegated subagent spawned by another worker
 * (e.g. Pi/Paseo subagents carrying `paseo.parent-agent-id` or `parentAgentId`), or null
 * for top-level user / Vesper worker sessions.
 */
export function getDelegatedParentAgentId(
  agent:
    | {
        labels?: Record<string, unknown> | null;
        parentAgentId?: unknown;
      }
    | null
    | undefined,
): string | null {
  if (!agent) return null;
  const labels = agent.labels;
  const dispatchedBy =
    labels && typeof labels === "object" ? labels[BOT_DISPATCHED_BY_LABEL] : undefined;
  const isVesperDispatched = typeof dispatchedBy === "string" && dispatchedBy.trim().length > 0;
  if (typeof agent.parentAgentId === "string" && agent.parentAgentId.trim().length > 0) {
    return isVesperDispatched ? null : agent.parentAgentId.trim();
  }
  if (labels && typeof labels === "object") {
    const parentId = labels[PASEO_PARENT_AGENT_LABEL];
    if (typeof parentId === "string" && parentId.trim().length > 0 && !isVesperDispatched) {
      return parentId.trim();
    }
  }
  return null;
}

/**
 * Returns true if an agent is a delegated/internal subagent spawned by another worker
 * (e.g. Pi/Paseo subagents carrying `paseo.parent-agent-id`, `parentAgentId`, or `internal: true`),
 * rather than a top-level user or Vesper worker session.
 */
export function isDelegatedSubagent(
  agent:
    | {
        labels?: Record<string, unknown> | null;
        parentAgentId?: unknown;
        internal?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (!agent) return false;
  if (agent.internal === true) return true;
  return getDelegatedParentAgentId(agent) !== null;
}

export const BotThreadKindSchema = z.enum(["general", "project", "custom"]);
export type BotThreadKind = z.infer<typeof BotThreadKindSchema>;

const GENERIC_PROJECT_KEYS = new Set([
  "",
  "general",
  "inbox",
  "收件箱",
  "tmp",
  "temp",
  "home",
  "users",
  "root",
  "workspace",
  "workspaces",
  "personal-bot",
  ".paseo",
]);

const OPAQUE_ID_RE =
  /^(?:(?:prj|wks|srv|agt|usr|org)_[a-z0-9_-]{6,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,})$/i;

/**
 * Normalizes a project display name / repo basename into a stable lowercase thread key
 * (preserving underscores/hyphens so e.g. `hot_graphv3` and `anime_director` stay distinct).
 * Returns null for generic/empty names or opaque internal IDs (e.g. `prj_*`, `wks_*`, UUIDs)
 * that should be resolved to a real project name first or stay in the Inbox thread.
 */
export function normalizeProjectThreadKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const leaf = trimmed.includes("/") || trimmed.includes("\\")
    ? trimmed.split(/[\\/]/).filter(Boolean).pop() ?? trimmed
    : trimmed;
  const key = leaf
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9._\u4e00-\u9fff-]/g, "");
  if (!key || GENERIC_PROJECT_KEYS.has(key) || OPAQUE_ID_RE.test(key)) return null;
  return key;
}

export const SUBAGENT_CALLBACK_GRACE_MS = 45_000;

/**
 * Returns true when a delegated subagent finished/updated AFTER its parent worker's
 * last turn (`latestSubagentUpdatedAt > parentUpdatedAt`) and within `graceMs`, indicating
 * Paseo is still in the brief handoff window (~2-15s) before delivering the `agent_finished`
 * callback and waking the parent back to `running`.
 */
export function hasPendingSubagentCallback(
  parentUpdatedAt: string | null | undefined,
  latestSubagentUpdatedAt: string | null | undefined,
  nowMs = Date.now(),
  graceMs = SUBAGENT_CALLBACK_GRACE_MS,
): boolean {
  if (!latestSubagentUpdatedAt || graceMs <= 0) return false;
  const childMs = Date.parse(latestSubagentUpdatedAt);
  if (!Number.isFinite(childMs)) return false;
  const ageMs = nowMs - childMs;
  if (ageMs > graceMs || ageMs < -10_000) return false;
  if (!parentUpdatedAt) return true;
  const parentMs = Date.parse(parentUpdatedAt);
  if (!Number.isFinite(parentMs)) return true;
  return childMs > parentMs;
}

export const WorkerPermissionPolicySchema = z.enum(["auto", "full", "default"]);
export type WorkerPermissionPolicy = z.infer<typeof WorkerPermissionPolicySchema>;

export const SenseGuardModeSchema = z.enum(["off", "balanced", "strict"]);
export type SenseGuardMode = z.infer<typeof SenseGuardModeSchema>;

export const TaskRiskLevelSchema = z.enum(["low", "medium", "high"]);
export type TaskRiskLevel = z.infer<typeof TaskRiskLevelSchema>;

export const WorkspaceIsolationModeSchema = z.enum(["auto", "worktree", "directory"]);
export type WorkspaceIsolationMode = z.infer<typeof WorkspaceIsolationModeSchema>;

export const WorktreeActionSchema = z.enum(["branch-off", "checkout"]);
export type WorktreeAction = z.infer<typeof WorktreeActionSchema>;

export const WorkerProfileHostOverrideSchema = z.object({
  provider: z.string().default(""),
  thinkingOptionId: z.string().default(""),
});
export type WorkerProfileHostOverride = z.infer<typeof WorkerProfileHostOverrideSchema>;

export const WorkerProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: z.string().default(""),
  thinkingOptionId: z.string().default(""),
  hostOverrides: z.record(z.string(), WorkerProfileHostOverrideSchema).default({}),
  riskLevels: z.array(TaskRiskLevelSchema).default([]),
  useWhen: z.string().default(""),
  enabled: z.boolean().default(true),
  builtIn: z.boolean().optional(),
});
export type WorkerProfile = z.infer<typeof WorkerProfileSchema>;

export const DEFAULT_WORKER_PROFILES: WorkerProfile[] = [
  {
    id: "quick",
    name: "轻量排查",
    provider: "",
    thinkingOptionId: "",
    hostOverrides: {},
    riskLevels: ["low"],
    useWhen: "只读检查、日志排查、简单查询、清理或轻量脚本",
    enabled: true,
    builtIn: true,
  },
  {
    id: "standard",
    name: "主力开发",
    provider: "",
    thinkingOptionId: "",
    hostOverrides: {},
    riskLevels: ["medium"],
    useWhen: "常规功能开发、修 Bug、单测与文档改动",
    enabled: true,
    builtIn: true,
  },
  {
    id: "deep",
    name: "深度攻坚",
    provider: "",
    thinkingOptionId: "",
    hostOverrides: {},
    riskLevels: ["high"],
    useWhen: "复杂架构设计、疑难排障、高风险重构或深度代码评审",
    enabled: true,
    builtIn: true,
  },
];

export const PersonalBotSettingsSchema = z.object({
  botName: z.string().default("Vesper"),
  provider: z.string().default(""),
  thinkingOptionId: z.string().default(""),
  workerProvider: z.string().default(""),
  workerProfiles: z.array(WorkerProfileSchema).default(DEFAULT_WORKER_PROFILES),
  workerPermissionMode: WorkerPermissionPolicySchema.default("auto"),
  senseGuard: SenseGuardModeSchema.default("balanced"),
  botDirectory: z.string().default(""),
  autoReportWorkers: z.boolean().default(true),
  autoWakeCommander: z.boolean().default(true),
  autoArchiveCompletedWorkers: z.boolean().default(true),
  autoArchiveDelayHours: z.number().int().min(1).max(168).default(2),
  notifyOnWorkerEvent: z.boolean().default(true),
  staleWorkspaceHours: z.number().int().min(1).max(720).default(24),
  remoteSshHosts: z.string().default(""),
  customInstructions: z.string().default(""),
});

export type PersonalBotSettings = z.infer<typeof PersonalBotSettingsSchema>;

export const DEFAULT_PERSONAL_BOT_SETTINGS: PersonalBotSettings =
  PersonalBotSettingsSchema.parse({});

export const personalBotSettings = defineSettings({
  id: "personal-bot-settings",
  scope: "host",
  version: 2,
  schema: PersonalBotSettingsSchema,
  migrate(values) {
    if (!values || typeof values !== "object") return DEFAULT_PERSONAL_BOT_SETTINGS;
    const rec = { ...(values as Record<string, unknown>) };
    if (!rec.botName || rec.botName === "Personal Bot") {
      rec.botName = "Vesper";
    }
    return PersonalBotSettingsSchema.parse(rec);
  },
});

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
  hostId: z.string().optional(),
  hostLabel: z.string().optional(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  agentId: z.string(),
  status: DispatchCardStatusSchema,
  summary: z.string().optional(),
  provider: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  profileName: z.string().optional(),
});
export type DispatchCardData = z.infer<typeof DispatchCardDataSchema>;

export const HubHostItemSchema = z.object({
  serverId: z.string(),
  label: z.string(),
  status: z.string(),
  isSelf: z.boolean(),
  transport: z.enum(["self", "daemon", "app-bridge"]),
});
export type HubHostItem = z.infer<typeof HubHostItemSchema>;

export const HubWorkerItemSchema = z.object({
  hostId: z.string(),
  hostLabel: z.string(),
  agentId: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  projectName: z.string().nullable().optional(),
  botAgentId: z.string().nullable().optional(),
  taskTitle: z.string(),
  provider: z.string(),
  status: DispatchCardStatusSchema,
  updatedAt: z.string(),
  lastUserMessageAt: z.string().nullable().optional(),
});
export type HubWorkerItem = z.infer<typeof HubWorkerItemSchema>;

export const HubWorkspaceAgentItemSchema = z.object({
  agentId: z.string(),
  title: z.string(),
  provider: z.string(),
  status: DispatchCardStatusSchema,
  updatedAt: z.string(),
  lastUserMessageAt: z.string().nullable().optional(),
  isDispatched: z.boolean(),
  isStale: z.boolean(),
  observedMessages: z.number().int().optional(),
  lastMessageRole: z.enum(["assistant", "user"]).nullable().optional(),
  lastMessagePreview: z.string().nullable().optional(),
});
export type HubWorkspaceAgentItem = z.infer<typeof HubWorkspaceAgentItemSchema>;

export const HubWorkspaceItemSchema = z.object({
  hostId: z.string(),
  hostLabel: z.string(),
  id: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  title: z.string(),
  directory: z.string(),
  status: z.string(),
  agentCount: z.number().int(),
  runningCount: z.number().int(),
  attentionCount: z.number().int(),
  primaryAgentId: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  isStale: z.boolean(),
  agents: z.array(HubWorkspaceAgentItemSchema).optional(),
});
export type HubWorkspaceItem = z.infer<typeof HubWorkspaceItemSchema>;

export const HubProjectItemSchema = z.object({
  hostId: z.string(),
  hostLabel: z.string(),
  id: z.string(),
  displayName: z.string(),
  rootPath: z.string(),
});
export type HubProjectItem = z.infer<typeof HubProjectItemSchema>;

export const ThreadContextUsageSchema = z.object({
  usedTokens: z.number().nonnegative().nullable().optional(),
  maxTokens: z.number().positive().nullable().optional(),
  percentage: z.number().min(0).max(100).nullable().optional(),
  totalCostUsd: z.number().nonnegative().nullable().optional(),
  inputTokens: z.number().nonnegative().nullable().optional(),
  cachedInputTokens: z.number().nonnegative().nullable().optional(),
  outputTokens: z.number().nonnegative().nullable().optional(),
  source: z.enum(["live", "session"]).optional(),
});
export type ThreadContextUsage = z.infer<typeof ThreadContextUsageSchema>;

export const BotChatThreadSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  status: z.string(),
  provider: z.string(),
  updatedAt: z.string(),
  hasMessages: z.boolean().optional(),
  lastMessageAt: z.string().nullable().optional(),
  threadKind: BotThreadKindSchema.default("general"),
  projectKey: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  contextUsage: ThreadContextUsageSchema.nullable().optional(),
});
export type BotChatThread = z.infer<typeof BotChatThreadSchema>;

export const BotResolvedDecisionRuleSchema = z.object({
  id: z.string(),
  threadAgentId: z.string(),
  resolvedAtMs: z.number(),
  resolveAllPrior: z.boolean().default(false),
  keywords: z.array(z.string()).default([]),
});
export type BotResolvedDecisionRule = z.infer<typeof BotResolvedDecisionRuleSchema>;

export const PendingDecisionItemSchema = z.object({
  canonicalKey: z.string(),
  threadAgentId: z.string(),
  timestampMs: z.number(),
});
export type PendingDecisionItem = z.infer<typeof PendingDecisionItemSchema>;

export const PersistedMessageImageRefSchema = z.object({
  id: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  size: z.number().nonnegative(),
  path: z.string(),
});
export type PersistedMessageImageRef = z.infer<typeof PersistedMessageImageRefSchema>;

export const PersistedMessageImagesEntrySchema = z.object({
  agentId: z.string(),
  messageId: z.string().optional(),
  text: z.string(),
  sentAtMs: z.number(),
  images: z.array(PersistedMessageImageRefSchema),
});
export type PersistedMessageImagesEntry = z.infer<typeof PersistedMessageImagesEntrySchema>;

export const getHubStateRpc = defineRpc({
  name: "personal-bot.get-hub-state",
  input: z.object({}),
  output: z.object({
    bot: z
      .object({
        hostId: z.string(),
        hostLabel: z.string(),
        workspaceId: z.string(),
        agentId: z.string(),
        status: z.string(),
        provider: z.string(),
        title: z.string(),
        contextUsage: ThreadContextUsageSchema.nullable().optional(),
      })
      .nullable(),
    botChats: z.array(BotChatThreadSchema),
    hosts: z.array(HubHostItemSchema),
    summary: z.object({
      running: z.number().int(),
      attention: z.number().int(),
      idle: z.number().int(),
      stale: z.number().int(),
      totalWorkspaces: z.number().int(),
      totalAgents: z.number().int(),
      onlineHosts: z.number().int(),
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
    resolvedDecisionRules: z.array(BotResolvedDecisionRuleSchema).default([]),
    pendingDecisions: z.array(PendingDecisionItemSchema).default([]),
    messageImages: z.array(PersistedMessageImagesEntrySchema).default([]),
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

export const newBotChatRpc = defineRpc({
  name: "personal-bot.new-chat",
  input: z.object({
    title: z.string().optional(),
    provider: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    replaceEmptyAgentId: z.string().optional(),
    carryContext: z.boolean().optional(),
    mode: z.enum(["reset", "thread"]).optional(),
    threadKind: BotThreadKindSchema.optional(),
    projectName: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    workspaceId: z.string().optional(),
    agentId: z.string().optional(),
    title: z.string().optional(),
    threadKind: BotThreadKindSchema.optional(),
    projectKey: z.string().nullable().optional(),
    created: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const ComposerImageInputSchema = z.object({
  name: z.string().max(200).optional(),
  mimeType: z.string().min(1).max(80),
  data: z.string().min(1),
  size: z.number().nonnegative().optional(),
});
export type ComposerImageInput = z.infer<typeof ComposerImageInputSchema>;

export const ComposerFileInputSchema = z.object({
  name: z.string().min(1).max(200),
  mimeType: z.string().max(120).optional(),
  size: z.number().nonnegative(),
  textContent: z.string().optional(),
  base64Data: z.string().optional(),
});
export type ComposerFileInput = z.infer<typeof ComposerFileInputSchema>;

export const sendToBotRpc = defineRpc({
  name: "personal-bot.send-prompt",
  input: z
    .object({
      prompt: z.string(),
      agentId: z.string().optional(),
      images: z.array(ComposerImageInputSchema).max(8).optional(),
      files: z.array(ComposerFileInputSchema).max(8).optional(),
    })
    .refine(
      (v) =>
        v.prompt.trim().length > 0 ||
        (v.images?.length ?? 0) > 0 ||
        (v.files?.length ?? 0) > 0,
      { message: "Provide a message, image, or file attachment." },
    ),
  output: z.object({
    ok: z.boolean(),
    workspaceId: z.string().optional(),
    agentId: z.string().optional(),
    savedFiles: z
      .array(
        z.object({
          name: z.string(),
          savedPath: z.string(),
          size: z.number(),
        }),
      )
      .optional(),
    error: z.string().optional(),
  }),
});

export const VesperMigrationThreadSchema = z.object({
  title: z.string(),
  threadKind: BotThreadKindSchema,
  projectName: z.string().nullable().optional(),
  recentSummary: z.string().optional(),
});

export const VesperMigrationBundleSchema = z.object({
  schemaVersion: z.literal(1),
  exportedAt: z.string(),
  sourceHostId: z.string(),
  sourceHostLabel: z.string(),
  settings: z.record(z.string(), z.unknown()).optional(),
  memoryMd: z.string().default(""),
  projectsMd: z.string().default(""),
  routinesJson: z.string().nullable().optional(),
  managedSessionsJson: z.string().nullable().optional(),
  trackedWorkersJson: z.string().nullable().optional(),
  resolvedDecisionsJson: z.string().nullable().optional(),
  heartbeatStateJson: z.string().nullable().optional(),
  threads: z.array(VesperMigrationThreadSchema).default([]),
});
export type VesperMigrationBundle = z.infer<typeof VesperMigrationBundleSchema>;

export const exportMigrationBundleRpc = defineRpc({
  name: "personal-bot.export-migration-bundle",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    bundleJson: z.string().optional(),
    sourceHostId: z.string().optional(),
    sourceHostLabel: z.string().optional(),
    threadCount: z.number().optional(),
    memoryChars: z.number().optional(),
    projectsChars: z.number().optional(),
    error: z.string().optional(),
  }),
});

export const importMigrationBundleRpc = defineRpc({
  name: "personal-bot.import-migration-bundle",
  input: z.object({
    bundleJson: z.string().min(2),
    recreateThreads: z.boolean().optional(),
    preserveProvider: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    backupDir: z.string().optional(),
    importedFiles: z.array(z.string()).optional(),
    recreatedThreads: z.array(z.string()).optional(),
    promotedToLocalWorkers: z.number().optional(),
    adjustedProvider: z.string().optional(),
    mergedSettings: PersonalBotSettingsSchema.optional(),
    warnings: z.array(z.string()).optional(),
    error: z.string().optional(),
  }),
});

export const archiveBotChatRpc = defineRpc({
  name: "personal-bot.archive-chat",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    nextAgentId: z.string().optional(),
    createdFresh: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const archiveWorkspaceRpc = defineRpc({
  name: "personal-bot.archive-workspace",
  input: z.object({
    hostId: z.string().optional(),
    workspaceId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const archiveAgentRpc = defineRpc({
  name: "personal-bot.archive-agent",
  input: z.object({
    hostId: z.string().optional(),
    agentId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const readFilePreviewRpc = defineRpc({
  name: "personal-bot.read-file-preview",
  input: z.object({
    path: z.string().min(1),
    hostId: z.string().optional(),
    hostLabel: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    path: z.string(),
    fileName: z.string(),
    source: z.enum(["local", "ssh", "none"]).optional(),
    hostLabel: z.string().optional(),
    sshTarget: z.string().optional(),
    content: z.string().optional(),
    imageDataUrl: z.string().optional(),
    truncated: z.boolean().optional(),
    totalBytes: z.number().int().optional(),
    isBinary: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const AppHostDescriptorSchema = z.object({
  serverId: z.string(),
  label: z.string(),
  status: z.string(),
});
export type AppHostDescriptor = z.infer<typeof AppHostDescriptorSchema>;

export const registerAppHostsRpc = defineRpc({
  name: "personal-bot.register-app-hosts",
  input: z.object({
    hosts: z.array(AppHostDescriptorSchema),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const BridgeCommandSchema = z.object({
  requestId: z.string(),
  serverId: z.string(),
  action: z.enum([
    "collect-host",
    "dispatch-worker",
    "inspect-worker",
    "message-worker",
    "approve-worker",
    "archive-agent",
    "archive-workspace",
  ]),
  payload: z.record(z.string(), z.unknown()),
});
export type BridgeCommand = z.infer<typeof BridgeCommandSchema>;

export const hostBridgeSub = defineSubscription({
  name: "personal-bot.host-bridge",
  input: z.object({}),
  event: BridgeCommandSchema,
});

export const hostBridgeReplyRpc = defineRpc({
  name: "personal-bot.host-bridge-reply",
  input: z.object({
    requestId: z.string(),
    ok: z.boolean(),
    data: z.unknown().optional(),
    error: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const RoutineScheduleSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("daily"),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }),
  z.object({
    kind: z.literal("interval"),
    minutes: z.number().int().min(5).max(1440),
  }),
]);
export type RoutineSchedule = z.infer<typeof RoutineScheduleSchema>;

export const RoutineItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  prompt: z.string(),
  schedule: RoutineScheduleSchema,
  enabled: z.boolean(),
  builtIn: z.boolean().default(false),
  notifyOnRun: z.boolean().default(true),
  lastRunAt: z.string().nullable().default(null),
  nextRunAt: z.string().nullable().default(null),
  lastStatus: z.enum(["never", "ok", "error"]).default("never"),
  lastError: z.string().optional(),
});
export type RoutineItem = z.infer<typeof RoutineItemSchema>;

export const listRoutinesRpc = defineRpc({
  name: "personal-bot.list-routines",
  input: z.object({}),
  output: z.object({
    routines: z.array(RoutineItemSchema),
  }),
});

export const upsertRoutineRpc = defineRpc({
  name: "personal-bot.upsert-routine",
  input: z.object({
    id: z.string().optional(),
    title: z.string().min(1).max(120),
    description: z.string().max(300).default(""),
    prompt: z.string().min(1).max(4000),
    schedule: RoutineScheduleSchema,
    enabled: z.boolean().default(true),
    notifyOnRun: z.boolean().default(true),
  }),
  output: z.object({
    ok: z.boolean(),
    routine: RoutineItemSchema.optional(),
    error: z.string().optional(),
  }),
});

export const toggleRoutineRpc = defineRpc({
  name: "personal-bot.toggle-routine",
  input: z.object({
    id: z.string().min(1),
    enabled: z.boolean(),
  }),
  output: z.object({
    ok: z.boolean(),
    routine: RoutineItemSchema.optional(),
    error: z.string().optional(),
  }),
});

export const deleteRoutineRpc = defineRpc({
  name: "personal-bot.delete-routine",
  input: z.object({
    id: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const runRoutineNowRpc = defineRpc({
  name: "personal-bot.run-routine-now",
  input: z.object({
    id: z.string().min(1),
    agentId: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    agentId: z.string().optional(),
    routine: RoutineItemSchema.optional(),
    error: z.string().optional(),
  }),
});

export const MemoryDocKindSchema = z.enum(["memory", "projects"]);
export type MemoryDocKind = z.infer<typeof MemoryDocKindSchema>;

export const getMemoryRpc = defineRpc({
  name: "personal-bot.get-memory",
  input: z.object({
    doc: MemoryDocKindSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    content: z.string().optional(),
    updatedAt: z.string().optional(),
    filePath: z.string().optional(),
    charCount: z.number().optional(),
    undoCount: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
  }),
});

export const saveMemoryRpc = defineRpc({
  name: "personal-bot.save-memory",
  input: z.object({
    doc: MemoryDocKindSchema.optional(),
    content: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
    content: z.string().optional(),
    updatedAt: z.string().optional(),
    filePath: z.string().optional(),
    charCount: z.number().optional(),
    undoCount: z.number().int().nonnegative().optional(),
    redactedSecrets: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
  }),
});

export const undoMemoryRpc = defineRpc({
  name: "personal-bot.undo-memory",
  input: z.object({
    doc: MemoryDocKindSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    content: z.string().optional(),
    updatedAt: z.string().optional(),
    filePath: z.string().optional(),
    charCount: z.number().optional(),
    undoCount: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
  }),
});

export const getManagedSessionsRpc = defineRpc({
  name: "personal-bot.get-managed-sessions",
  input: z.object({}),
  output: z.object({
    botHostId: z.string(),
    botName: z.string().optional(),
    managedKeys: z.array(z.string()),
  }),
});

export const syncSessionOwnershipRpc = defineRpc({
  name: "personal-bot.sync-session-ownership",
  input: z.object({
    hostId: z.string().min(1),
    agentId: z.string().min(1),
    status: z.string().optional(),
    latestUserMessage: z.string().optional(),
  }),
  output: z.object({
    managed: z.boolean(),
    changed: z.boolean(),
  }),
});

export const handOffSessionRpc = defineRpc({
  name: "personal-bot.hand-off-session",
  input: z.object({
    hostId: z.string().min(1),
    hostLabel: z.string().optional(),
    workspaceId: z.string().optional(),
    workspaceName: z.string().optional(),
    agentId: z.string().min(1),
    taskTitle: z.string().optional(),
    provider: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    managed: z.boolean().optional(),
    mode: z.enum(["watching_live", "synced_idle"]).optional(),
    error: z.string().optional(),
  }),
});

export const releaseSessionRpc = defineRpc({
  name: "personal-bot.release-session",
  input: z.object({
    hostId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    managed: z.boolean().optional(),
    error: z.string().optional(),
  }),
});
