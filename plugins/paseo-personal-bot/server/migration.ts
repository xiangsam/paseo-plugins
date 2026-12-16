import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  DEFAULT_PERSONAL_BOT_SETTINGS,
  VesperMigrationBundleSchema,
  type PersonalBotSettings,
  type VesperMigrationBundle,
} from "../shared/contracts";
import { stripInboxFeedContextBlock } from "../shared/markdown-parser";
import { extractProviderId } from "../shared/worker-mode";
import {
  createCommanderChat,
  ensureProjectThread,
  getCommanderThreadMeta,
  listCommanderAgents,
} from "./bot-manager";
import { readDoc } from "./memory-store";

type PaseoApi = PluginHandlerContext["paseo"];

const DEFAULT_BOT_HOME_DIR = path.join(os.homedir(), ".paseo", "personal-bot");

const STATE_JSON_FILES = [
  "routines.json",
  "managed-sessions.json",
  "tracked-workers.json",
  "resolved-decisions.json",
  "heartbeat-state.json",
] as const;

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function copyIfExists(src: string, dest: string): Promise<boolean> {
  try {
    const content = await fs.readFile(src);
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    await fs.writeFile(dest, content, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export async function exportVesperMigrationBundle(input: {
  paseo: PaseoApi;
  settings: PersonalBotSettings;
  baseDir?: string;
}): Promise<VesperMigrationBundle> {
  const baseDir = input.baseDir ?? DEFAULT_BOT_HOME_DIR;
  const hostDir = await input.paseo.hosts.list().catch(() => null);
  const sourceHostId = hostDir?.self.serverId || "unknown";
  const sourceHostLabel = hostDir?.self.label || os.hostname();

  const [
    memorySnap,
    projectsSnap,
    routinesJson,
    managedSessionsJson,
    trackedWorkersJson,
    resolvedDecisionsJson,
    heartbeatStateJson,
  ] = await Promise.all([
    readDoc("memory", baseDir).catch(() => null),
    readDoc("projects", baseDir).catch(() => null),
    readOptionalFile(path.join(baseDir, "routines.json")),
    readOptionalFile(path.join(baseDir, "managed-sessions.json")),
    readOptionalFile(path.join(baseDir, "tracked-workers.json")),
    readOptionalFile(path.join(baseDir, "resolved-decisions.json")),
    readOptionalFile(path.join(baseDir, "heartbeat-state.json")),
  ]);

  const threads: VesperMigrationBundle["threads"] = [];
  try {
    const commanders = await listCommanderAgents(input.paseo);
    for (const agent of commanders.slice(0, 24)) {
      const meta = getCommanderThreadMeta(agent);
      let recentSummary: string | undefined;
      try {
        const tail = await input.paseo.agents
          .ref(agent.id)
          .timeline.refetch({ direction: "tail", limit: 6 });
        const snippets: string[] = [];
        for (const e of tail?.entries ?? []) {
          if (
            (e.item.type === "user_message" || e.item.type === "assistant_message") &&
            "text" in e.item &&
            typeof e.item.text === "string" &&
            e.item.text.trim()
          ) {
            const role = e.item.type === "user_message" ? "User" : "Vesper";
            const cleanedText =
              e.item.type === "user_message"
                ? stripInboxFeedContextBlock(e.item.text)
                : e.item.text;
            if (cleanedText.trim()) {
              snippets.push(`${role}: ${cleanedText.trim().replace(/\s+/g, " ").slice(0, 220)}`);
            }
          }
        }
        if (snippets.length > 0) {
          recentSummary = snippets.slice(-4).join("\n");
        }
      } catch {
        // Best-effort thread snippet
      }
      threads.push({
        title: agent.title || input.settings.botName || "Vesper",
        threadKind: meta.threadKind,
        projectName: meta.projectName ?? null,
        ...(recentSummary ? { recentSummary } : {}),
      });
    }
  } catch {
    // Proceed even if commander agents cannot be listed
  }

  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    sourceHostId,
    sourceHostLabel,
    settings: { ...DEFAULT_PERSONAL_BOT_SETTINGS, ...input.settings },
    memoryMd: memorySnap?.content ?? "",
    projectsMd: projectsSnap?.content ?? "",
    routinesJson,
    managedSessionsJson,
    trackedWorkersJson,
    resolvedDecisionsJson,
    heartbeatStateJson,
    threads,
  };
}

/**
 * Reconciles `tracked-workers.json` when moving Vesper onto a new host:
 * any worker whose `hostId` equals the target host's `selfId` is now LOCAL on the target
 * host (monitored natively by `agent.turn.after` via `managed-sessions.json`), so it must
 * be removed from the remote-polling list to avoid duplicate/invalid bridge polls.
 */
export function reconcileTrackedWorkersForTargetHost(
  rawTrackedJson: string | null | undefined,
  targetSelfId: string,
): { json: string | null; promotedToLocalCount: number; keptRemoteCount: number } {
  if (!rawTrackedJson || !rawTrackedJson.trim()) {
    return { json: null, promotedToLocalCount: 0, keptRemoteCount: 0 };
  }
  try {
    const parsed = JSON.parse(rawTrackedJson) as unknown;
    if (!Array.isArray(parsed)) {
      return { json: rawTrackedJson, promotedToLocalCount: 0, keptRemoteCount: 0 };
    }
    let promotedToLocalCount = 0;
    const kept = parsed.filter((item) => {
      if (item && typeof item === "object" && "hostId" in item) {
        const hId = String((item as { hostId?: unknown }).hostId ?? "");
        if (targetSelfId && hId === targetSelfId) {
          promotedToLocalCount += 1;
          return false;
        }
      }
      return true;
    });
    return {
      json: JSON.stringify(kept, null, 2),
      promotedToLocalCount,
      keptRemoteCount: kept.length,
    };
  } catch {
    return { json: null, promotedToLocalCount: 0, keptRemoteCount: 0 };
  }
}

export async function importVesperMigrationBundle(input: {
  paseo: PaseoApi;
  bundleJson: string;
  currentSettings: PersonalBotSettings;
  writeSettings?: (next: PersonalBotSettings) => Promise<void>;
  reloadWorkerMonitor?: () => Promise<void>;
  baseDir?: string;
  recreateThreads?: boolean;
  preserveProvider?: boolean;
}): Promise<{
  backupDir: string;
  importedFiles: string[];
  recreatedThreads: string[];
  promotedToLocalWorkers: number;
  adjustedProvider?: string;
  mergedSettings: PersonalBotSettings;
  warnings: string[];
}> {
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(input.bundleJson);
  } catch (err) {
    throw new Error(
      `Invalid migration JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const bundle = VesperMigrationBundleSchema.parse(rawParsed);
  const baseDir = input.baseDir ?? DEFAULT_BOT_HOME_DIR;
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });

  const warnings: string[] = [];
  const importedFiles: string[] = [];

  // 1. Automatic pre-migration backup of any existing target-host state.
  const backupStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(baseDir, `pre-migration-backup-${backupStamp}`);
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  for (const name of ["MEMORY.md", "PROJECTS.md", ...STATE_JSON_FILES]) {
    await copyIfExists(path.join(baseDir, name), path.join(backupDir, name));
  }

  // 2. Write MEMORY.md & PROJECTS.md
  if (typeof bundle.memoryMd === "string" && bundle.memoryMd.trim()) {
    await fs.writeFile(path.join(baseDir, "MEMORY.md"), bundle.memoryMd, {
      encoding: "utf8",
      mode: 0o600,
    });
    importedFiles.push("MEMORY.md");
  }
  if (typeof bundle.projectsMd === "string" && bundle.projectsMd.trim()) {
    await fs.writeFile(path.join(baseDir, "PROJECTS.md"), bundle.projectsMd, {
      encoding: "utf8",
      mode: 0o600,
    });
    importedFiles.push("PROJECTS.md");
  }

  // 3. Identify target host selfId so tracked-workers.json flips cleanly.
  const hostDir = await input.paseo.hosts.list().catch(() => null);
  const targetSelfId = hostDir?.self.serverId ?? "";

  const writeOptionalState = async (fileName: string, content: string | null | undefined) => {
    if (typeof content !== "string" || !content.trim()) return;
    // Validate JSON syntax before persisting.
    JSON.parse(content);
    await fs.writeFile(path.join(baseDir, fileName), content, {
      encoding: "utf8",
      mode: 0o600,
    });
    importedFiles.push(fileName);
  };

  await writeOptionalState("routines.json", bundle.routinesJson);
  await writeOptionalState("managed-sessions.json", bundle.managedSessionsJson);
  await writeOptionalState("resolved-decisions.json", bundle.resolvedDecisionsJson);
  await writeOptionalState("heartbeat-state.json", bundle.heartbeatStateJson);

  const reconciledTracked = reconcileTrackedWorkersForTargetHost(
    bundle.trackedWorkersJson,
    targetSelfId,
  );
  if (reconciledTracked.json) {
    await fs.writeFile(
      path.join(baseDir, "tracked-workers.json"),
      reconciledTracked.json,
      { encoding: "utf8", mode: 0o600 },
    );
    importedFiles.push("tracked-workers.json");
  }

  // 4. Validate provider compatibility on target host before persisting settings.
  const mergedSettings: PersonalBotSettings = {
    ...DEFAULT_PERSONAL_BOT_SETTINGS,
    ...input.currentSettings,
    ...(bundle.settings ?? {}),
  };
  let adjustedProvider: string | undefined;
  const preserveProvider = input.preserveProvider ?? true;
  if (!preserveProvider) {
    mergedSettings.provider = input.currentSettings.provider;
  } else if (mergedSettings.provider?.trim()) {
    try {
      const snap = await input.paseo.providers.snapshot();
      const targetProviderId = extractProviderId(mergedSettings.provider);
      const entry = (snap.entries ?? []).find((e) => e.provider === targetProviderId);
      const available = Boolean(entry && entry.enabled && entry.status === "ready");
      if (!available) {
        warnings.push(
          `Imported commander provider "${mergedSettings.provider}" is not available on this host; reset to auto-detect.`,
        );
        mergedSettings.provider = "";
        adjustedProvider = "(auto)";
      }
    } catch {
      // Proceed with imported provider if snapshot is unavailable
    }
  }

  if (input.writeSettings) {
    await input.writeSettings(mergedSettings);
    importedFiles.push("personal-bot-settings.json");
  }

  // 5. Reload live worker monitor from newly imported files.
  if (input.reloadWorkerMonitor) {
    await input.reloadWorkerMonitor();
  }

  // 6. Recreate matching #project and custom threads on the target host.
  const recreatedThreads: string[] = [];
  if (input.recreateThreads !== false && bundle.threads.length > 0) {
    for (const thread of bundle.threads) {
      if (thread.threadKind === "general") continue;
      try {
        if (thread.threadKind === "project" && thread.projectName?.trim()) {
          const created = await ensureProjectThread(
            input.paseo,
            mergedSettings,
            thread.projectName.trim(),
          );
          if (created?.created) {
            recreatedThreads.push(created.title);
          }
        } else if (thread.threadKind === "custom" && thread.title?.trim()) {
          const existing = await listCommanderAgents(input.paseo);
          const already = existing.some(
            (a) => (a.title || "").trim().toLowerCase() === thread.title.trim().toLowerCase(),
          );
          if (!already) {
            const created = await createCommanderChat(input.paseo, mergedSettings, {
              mode: "thread",
              threadKind: "custom",
              title: thread.title.trim(),
            });
            recreatedThreads.push(created.title);
          }
        }
      } catch (err) {
        warnings.push(
          `Could not recreate thread "${thread.title}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    backupDir,
    importedFiles,
    recreatedThreads,
    promotedToLocalWorkers: reconciledTracked.promotedToLocalCount,
    ...(adjustedProvider ? { adjustedProvider } : {}),
    mergedSettings,
    warnings,
  };
}
