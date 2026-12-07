import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { ClaudeModelSyncSettings } from "../shared/contracts";

export interface PaseoThinkingOption {
  id: string;
  label: string;
  isDefault?: boolean;
}

export interface PaseoSyncedModel {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  thinkingOptions?: PaseoThinkingOption[];
}

export interface ParsedClaudeSettings {
  models: PaseoSyncedModel[];
  modeUsed: "replace" | "append" | "none";
  defaultModel: string | null;
  fingerprint: string;
}

const BARE_ALIASES = new Set(["opus", "sonnet", "haiku", "fable"]);

const ALIAS_ENV_MAP: Record<string, string> = {
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
};

const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

export function resolveClaudeSettingsPath(customPath?: string): string {
  const trimmed = customPath?.trim();
  if (trimmed) {
    return trimmed.startsWith("~")
      ? path.join(os.homedir(), trimmed.slice(1))
      : path.resolve(trimmed);
  }
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) {
    const resolvedDir = configDir.startsWith("~")
      ? path.join(os.homedir(), configDir.slice(1))
      : path.resolve(configDir);
    return path.join(resolvedDir, "settings.json");
  }
  return path.join(os.homedir(), ".claude", "settings.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCapabilitiesMap(raw: unknown): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  if (typeof raw !== "string" || !raw.trim()) return map;
  for (const entry of raw.split(";")) {
    const eqIndex = entry.indexOf("=");
    if (eqIndex <= 0) continue;
    const modelId = entry.slice(0, eqIndex).trim();
    const capsRaw = entry.slice(eqIndex + 1).trim();
    if (!modelId || !capsRaw) continue;
    const caps = new Set(
      capsRaw
        .split(",")
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean),
    );
    if (caps.size > 0) {
      map.set(modelId, caps);
    }
  }
  return map;
}

function stripOneMillionSuffix(id: string): string {
  return id.replace(/\[1m\]$/i, "");
}

function lookupCapabilities(
  modelId: string,
  capMap: Map<string, Set<string>>,
  env: Record<string, unknown>,
): Set<string> | undefined {
  const direct = capMap.get(modelId) ?? capMap.get(stripOneMillionSuffix(modelId));
  if (direct) return direct;

  const envKey = ALIAS_ENV_MAP[modelId.toLowerCase()];
  if (envKey && typeof env[envKey] === "string") {
    const target = (env[envKey] as string).trim();
    return capMap.get(target) ?? capMap.get(stripOneMillionSuffix(target));
  }
  return undefined;
}

function lookupDefaultEffort(
  modelId: string,
  modelSettings: Record<string, unknown>,
  env: Record<string, unknown>,
): string {
  const candidates = [modelId, stripOneMillionSuffix(modelId)];
  const envKey = ALIAS_ENV_MAP[modelId.toLowerCase()];
  if (envKey && typeof env[envKey] === "string") {
    const target = (env[envKey] as string).trim();
    candidates.push(target, stripOneMillionSuffix(target));
  }
  for (const key of candidates) {
    const cfg = modelSettings[key];
    if (isRecord(cfg) && typeof cfg.effortLevel === "string") {
      const level = cfg.effortLevel.trim().toLowerCase();
      if (VALID_EFFORTS.has(level)) return level;
    }
  }
  return "high";
}

function buildThinkingOptions(
  modelId: string,
  capMap: Map<string, Set<string>>,
  modelSettings: Record<string, unknown>,
  env: Record<string, unknown>,
): PaseoThinkingOption[] | undefined {
  const caps = lookupCapabilities(modelId, capMap, env);
  if (!caps || !caps.has("effort")) return undefined;

  const opts: PaseoThinkingOption[] = [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
  ];
  if (caps.has("xhigh_effort")) {
    opts.push({ id: "xhigh", label: "Extra High" });
  }
  if (caps.has("max_effort")) {
    opts.push({ id: "max", label: "Max" });
  }

  const preferredDefault = lookupDefaultEffort(modelId, modelSettings, env);
  const defaultId = opts.some((o) => o.id === preferredDefault) ? preferredDefault : "high";
  return opts.map((o) => (o.id === defaultId ? { ...o, isDefault: true } : o));
}

export function parseClaudeSettings(
  rawJson: string,
  settings: ClaudeModelSyncSettings,
): ParsedClaudeSettings {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isRecord(parsed)) {
    return { models: [], modeUsed: "none", defaultModel: null, fingerprint: "" };
  }

  const modelPicker = isRecord(parsed.modelPicker) ? parsed.modelPicker : null;
  const rawOptions = Array.isArray(modelPicker?.options) ? modelPicker.options : [];
  if (rawOptions.length === 0) {
    return { models: [], modeUsed: "none", defaultModel: null, fingerprint: "" };
  }

  const env = isRecord(parsed.env) ? parsed.env : {};
  const modelSettings = isRecord(parsed.modelSettings) ? parsed.modelSettings : {};
  const capMap = settings.parseCapabilities
    ? parseCapabilitiesMap(env.CLAUDE_CODE_MODEL_CAPABILITIES)
    : new Map<string, Set<string>>();

  const defaultModel =
    typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : null;

  const seen = new Set<string>();
  const models: PaseoSyncedModel[] = [];

  for (const item of rawOptions) {
    if (!isRecord(item)) continue;
    const rawId = typeof item.model === "string" ? item.model.trim() : "";
    if (!rawId || seen.has(rawId)) continue;
    if (!settings.includeAliases && BARE_ALIASES.has(rawId.toLowerCase())) continue;
    seen.add(rawId);

    const label =
      typeof item.label === "string" && item.label.trim() ? item.label.trim() : rawId;
    const description =
      typeof item.description === "string" && item.description.trim()
        ? item.description.trim()
        : undefined;
    const thinkingOptions = settings.parseCapabilities
      ? buildThinkingOptions(rawId, capMap, modelSettings, env)
      : undefined;

    const entry: PaseoSyncedModel = {
      id: rawId,
      label,
      ...(description ? { description } : {}),
      ...(defaultModel && rawId === defaultModel ? { isDefault: true } : {}),
      ...(thinkingOptions ? { thinkingOptions } : {}),
    };
    models.push(entry);
  }

  if (models.length === 0) {
    return { models: [], modeUsed: "none", defaultModel, fingerprint: "" };
  }

  const replaceBuiltIn = Boolean(modelPicker?.replaceBuiltInOptions);
  const modeUsed: "replace" | "append" =
    settings.mode === "replace"
      ? "replace"
      : settings.mode === "append"
        ? "append"
        : replaceBuiltIn
          ? "replace"
          : "append";

  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify({ modeUsed, models }))
    .digest("hex");

  return {
    models,
    modeUsed,
    defaultModel,
    fingerprint,
  };
}
