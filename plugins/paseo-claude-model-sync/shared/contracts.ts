import {
  defineRpc,
  defineSettings,
  defineSubscription,
} from "@getpaseo/plugin";
import { z } from "zod";

export const SyncModeSchema = z.enum(["auto", "replace", "append"]);
export type SyncMode = z.infer<typeof SyncModeSchema>;

export const ClaudeModelSyncSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  mode: SyncModeSchema.default("auto"),
  settingsPath: z.string().default(""),
  parseCapabilities: z.boolean().default(true),
  includeAliases: z.boolean().default(true),
  autoRefresh: z.boolean().default(true),
});

export type ClaudeModelSyncSettings = z.infer<typeof ClaudeModelSyncSettingsSchema>;

export const DEFAULT_CLAUDE_MODEL_SYNC_SETTINGS: ClaudeModelSyncSettings =
  ClaudeModelSyncSettingsSchema.parse({});

export const claudeModelSyncSettings = defineSettings({
  id: "claude-model-sync-settings",
  scope: "host",
  version: 1,
  schema: ClaudeModelSyncSettingsSchema,
  migrate(values) {
    if (!values || typeof values !== "object") return DEFAULT_CLAUDE_MODEL_SYNC_SETTINGS;
    return ClaudeModelSyncSettingsSchema.parse(values);
  },
});

export const SyncStatusSchema = z.object({
  state: z.enum(["idle", "synced", "skipped", "disabled", "error"]),
  settingsPath: z.string(),
  modeUsed: z.enum(["replace", "append", "none"]),
  modelCount: z.number().int().nonnegative(),
  defaultModel: z.string().nullable(),
  changed: z.boolean(),
  lastSyncedAt: z.string().nullable(),
  message: z.string().optional(),
  error: z.string().optional(),
});

export type SyncStatus = z.infer<typeof SyncStatusSchema>;

export const syncNowRpc = defineRpc({
  name: "claude-model-sync.sync-now",
  input: z.object({
    force: z.boolean().default(false),
  }),
  output: SyncStatusSchema,
});

export const getStatusRpc = defineRpc({
  name: "claude-model-sync.get-status",
  input: z.object({}),
  output: SyncStatusSchema,
});

export const watchModelsSub = defineSubscription({
  name: "claude-model-sync.watch",
  input: z.object({}),
  event: SyncStatusSchema,
});
