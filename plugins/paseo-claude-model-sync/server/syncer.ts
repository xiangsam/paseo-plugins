import { readFile, stat } from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import {
  DEFAULT_CLAUDE_MODEL_SYNC_SETTINGS,
  type ClaudeModelSyncSettings,
  type SyncStatus,
} from "../shared/contracts";
import { parseClaudeSettings, resolveClaudeSettingsPath } from "./parser";

// Key-order-insensitive JSON so a Paseo config store that re-serializes model objects with a
// different key order is still recognised as "already in sync" (otherwise every unforced sync
// would re-patch the config and re-run the provider refresh).
function stableJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[k] = (v as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return v;
  });
}

export class ClaudeModelSyncController {
  private lastStatus: SyncStatus = {
    state: "idle",
    settingsPath: resolveClaudeSettingsPath(),
    modeUsed: "none",
    modelCount: 0,
    defaultModel: null,
    changed: false,
    lastSyncedAt: null,
  };
  private lastFingerprint: string | null = null;
  private lastMtimeMs: number | null = null;
  private watcher: FSWatcher | null = null;
  private watchedDir: string | null = null;
  private watchedFile: string | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private watcherPathStale = false;
  private activeSubscribers = new Map<
    number,
    { paseo: PaseoApi; push: (status: SyncStatus) => Promise<void> }
  >();
  private nextSubscriberId = 1;
  private syncQueue: Promise<SyncStatus> = Promise.resolve(this.lastStatus);

  constructor(private readonly readSettings: () => Promise<ClaudeModelSyncSettings>) {}

  getStatus(): SyncStatus {
    return this.lastStatus;
  }

  private lastBroadcastJson: string | null = null;

  private broadcast(status: SyncStatus): void {
    this.lastStatus = status;
    // Identical repeat statuses (e.g. "Up to date." after every touch of settings.json) are not
    // re-pushed to every connected client. New subscribers get the status explicitly in
    // addSubscriber, so nobody misses the current state.
    const json = JSON.stringify(status);
    if (json === this.lastBroadcastJson) return;
    this.lastBroadcastJson = json;
    for (const sub of this.activeSubscribers.values()) {
      void sub.push(status).catch(() => undefined);
    }
  }

  private getActivePaseo(): PaseoApi | null {
    for (const sub of this.activeSubscribers.values()) {
      return sub.paseo;
    }
    return null;
  }

  async addSubscriber(
    paseo: PaseoApi,
    push: (status: SyncStatus) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    const id = this.nextSubscriberId++;
    this.activeSubscribers.set(id, { paseo, push });

    try {
      const settings = await this.readSettings();
      this.ensureWatcher(resolveClaudeSettingsPath(settings.settingsPath));
      const status = await this.sync(paseo, false);
      await push(status).catch(() => undefined);
    } catch {
      // Initial sync error is already captured in lastStatus
      await push(this.lastStatus).catch(() => undefined);
    }

    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });

    this.activeSubscribers.delete(id);
    if (this.activeSubscribers.size === 0) {
      this.stopWatcher();
    }
  }

  async onSettingsChanged(): Promise<void> {
    if (this.activeSubscribers.size === 0) return;
    // Previously every settings save ran a *forced* sync: paseo.config.patch + a Claude
    // provider refresh, even when nothing affecting the output changed, and once per keystroke
    // while typing the settings.json path. Now: drop the cached file/fingerprint state so the
    // next sync re-reads and re-parses with the new options, then coalesce bursts through the
    // debounce. Unforced sync still patches whenever the parsed models differ from Paseo's
    // config (mode / capabilities / aliases / enabled / path changes), and skips otherwise.
    this.lastFingerprint = null;
    this.lastMtimeMs = null;
    this.watcherPathStale = true;
    this.scheduleDebouncedSync();
  }

  private ensureWatcher(settingsPath: string): void {
    const dir = path.dirname(settingsPath);
    const base = path.basename(settingsPath);
    if (this.watcher && this.watchedDir === dir && this.watchedFile === base) {
      return;
    }
    this.stopWatcher();

    try {
      this.watchedDir = dir;
      this.watchedFile = base;
      // Watch parent directory so atomic rename saves (magpie, editors) never break the watcher.
      this.watcher = watch(dir, (_eventType, filename) => {
        if (filename && filename.toString() !== base) return;
        this.scheduleDebouncedSync();
      });
      this.watcher.on("error", () => {
        this.stopWatcher();
      });
    } catch {
      this.stopWatcher();
    }
  }

  private stopWatcher(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore close errors
      }
      this.watcher = null;
    }
    this.watchedDir = null;
    this.watchedFile = null;
  }

  private scheduleDebouncedSync(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runDebouncedSync();
    }, 450);
  }

  private async runDebouncedSync(): Promise<void> {
    if (this.watcherPathStale) {
      this.watcherPathStale = false;
      const settings = await this.readSettings().catch(() => DEFAULT_CLAUDE_MODEL_SYNC_SETTINGS);
      // Subscribers may all have left while settings were being read
      if (this.activeSubscribers.size === 0) return;
      this.ensureWatcher(resolveClaudeSettingsPath(settings.settingsPath));
    }
    const paseo = this.getActivePaseo();
    if (!paseo) return;
    await this.sync(paseo, false).catch(() => undefined);
  }

  sync(paseo: PaseoApi, force: boolean): Promise<SyncStatus> {
    const next = this.syncQueue.then(() => this.runSync(paseo, force));
    this.syncQueue = next.catch(() => this.lastStatus);
    return next;
  }

  private async runSync(paseo: PaseoApi, force: boolean): Promise<SyncStatus> {
    const settings = await this.readSettings().catch(() => DEFAULT_CLAUDE_MODEL_SYNC_SETTINGS);
    const settingsPath = resolveClaudeSettingsPath(settings.settingsPath);

    if (!settings.enabled) {
      const status: SyncStatus = {
        state: "disabled",
        settingsPath,
        modeUsed: "none",
        modelCount: 0,
        defaultModel: null,
        changed: false,
        lastSyncedAt: this.lastStatus.lastSyncedAt,
        message: "Auto sync is disabled in settings.",
      };
      this.broadcast(status);
      return status;
    }

    let rawJson: string;
    let mtimeMs: number | null = null;
    try {
      const fileStat = await stat(settingsPath);
      mtimeMs = fileStat.mtimeMs;
      if (!force && this.lastMtimeMs !== null && this.lastMtimeMs === mtimeMs && this.lastFingerprint !== null) {
        return this.lastStatus;
      }
      rawJson = await readFile(settingsPath, "utf8");
    } catch (error) {
      const status: SyncStatus = {
        state: "skipped",
        settingsPath,
        modeUsed: "none",
        modelCount: 0,
        defaultModel: null,
        changed: false,
        lastSyncedAt: this.lastStatus.lastSyncedAt,
        message: "Claude settings.json not found on this host.",
        error: error instanceof Error ? error.message : String(error),
      };
      this.broadcast(status);
      return status;
    }

    let parsed;
    try {
      parsed = parseClaudeSettings(rawJson, settings);
    } catch (error) {
      const status: SyncStatus = {
        state: "error",
        settingsPath,
        modeUsed: "none",
        modelCount: 0,
        defaultModel: null,
        changed: false,
        lastSyncedAt: this.lastStatus.lastSyncedAt,
        error: `Failed to parse settings.json: ${error instanceof Error ? error.message : String(error)}`,
      };
      this.broadcast(status);
      return status;
    }

    this.lastMtimeMs = mtimeMs;

    if (parsed.models.length === 0 || parsed.modeUsed === "none") {
      const status: SyncStatus = {
        state: "skipped",
        settingsPath,
        modeUsed: "none",
        modelCount: 0,
        defaultModel: parsed.defaultModel,
        changed: false,
        lastSyncedAt: this.lastStatus.lastSyncedAt,
        message: "No modelPicker.options entries found; Paseo config left untouched.",
      };
      this.broadcast(status);
      return status;
    }

    try {
      const current = await paseo.config.get();
      const existingClaude =
        (current.config.providers?.claude as Record<string, unknown> | undefined) ?? {};

      const existingTarget =
        parsed.modeUsed === "replace"
          ? existingClaude.models
          : existingClaude.additionalModels;

      const alreadyMatches =
        !force &&
        (this.lastFingerprint === parsed.fingerprint ||
          stableJson(existingTarget) === stableJson(parsed.models));

      if (alreadyMatches) {
        this.lastFingerprint = parsed.fingerprint;
        const status: SyncStatus = {
          state: "synced",
          settingsPath,
          modeUsed: parsed.modeUsed,
          modelCount: parsed.models.length,
          defaultModel: parsed.defaultModel,
          changed: false,
          lastSyncedAt: this.lastStatus.lastSyncedAt ?? new Date().toISOString(),
          message: "Up to date.",
        };
        this.broadcast(status);
        return status;
      }

      const nextClaude: Record<string, unknown> = { ...existingClaude };
      if (parsed.modeUsed === "replace") {
        nextClaude.models = parsed.models;
        delete nextClaude.additionalModels;
      } else {
        nextClaude.additionalModels = parsed.models;
        delete nextClaude.models;
      }

      await paseo.config.patch({
        providers: {
          claude: nextClaude as Record<string, unknown>,
        },
      });

      if (settings.autoRefresh) {
        await paseo.providers.refresh({ providers: ["claude"] }).catch(() => undefined);
      }

      this.lastFingerprint = parsed.fingerprint;
      const status: SyncStatus = {
        state: "synced",
        settingsPath,
        modeUsed: parsed.modeUsed,
        modelCount: parsed.models.length,
        defaultModel: parsed.defaultModel,
        changed: true,
        lastSyncedAt: new Date().toISOString(),
      };
      this.broadcast(status);
      return status;
    } catch (error) {
      const status: SyncStatus = {
        state: "error",
        settingsPath,
        modeUsed: parsed.modeUsed,
        modelCount: parsed.models.length,
        defaultModel: parsed.defaultModel,
        changed: false,
        lastSyncedAt: this.lastStatus.lastSyncedAt,
        error: error instanceof Error ? error.message : String(error),
      };
      this.broadcast(status);
      return status;
    }
  }

  dispose(): void {
    this.stopWatcher();
    this.activeSubscribers.clear();
  }
}
