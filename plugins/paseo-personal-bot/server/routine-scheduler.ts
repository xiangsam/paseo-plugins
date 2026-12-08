import crypto from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  PERSONAL_BOT_HUB_SCREEN_ID,
  RoutineItemSchema,
  type PersonalBotSettings,
  type RoutineItem,
  type RoutineSchedule,
} from "../shared/contracts";
import { ensureCommanderBot, resolveBotDirectory } from "./bot-manager";

type PaseoApi = PluginHandlerContext["paseo"];

const BUILTIN_ROUTINES: RoutineItem[] = [
  {
    id: "builtin-daily-brief",
    title: "Daily Workspace Briefing / 每日工作区早报",
    description:
      "Summarize all active workspaces, running agents, pending approvals, and priorities across all connected hosts.",
    prompt:
      "Call personal_bot_overview and give me a crisp structured Markdown daily briefing grouped by host (local + remote), covering all active workspaces, running workers, items waiting for permission, and recommended next actions.",
    schedule: { kind: "daily", hour: 9, minute: 0 },
    enabled: false,
    builtIn: true,
    notifyOnRun: true,
    lastRunAt: null,
    nextRunAt: null,
    lastStatus: "never",
  },
  {
    id: "builtin-stale-cleanup",
    title: "Stale Workspace Audit / 闲置工作区清理审计",
    description:
      "Scan idle workspaces older than your threshold across all hosts and list safe archive candidates.",
    prompt:
      "Call personal_bot_overview({ includeLastReply: true }) to inspect the actual last messages of all non-running Agent Tabs and Workspaces across all hosts (never judge from title or idle time alone). Flag any tab waiting for my reply so we keep it, and present separate Agent Tab vs. Workspace cleanup candidates for confirmation before archiving.",
    schedule: { kind: "daily", hour: 18, minute: 30 },
    enabled: false,
    builtIn: true,
    notifyOnRun: true,
    lastRunAt: null,
    nextRunAt: null,
    lastStatus: "never",
  },
  {
    id: "builtin-monitor-workers",
    title: "Active Workers Sweep / 活跃 Worker 进度巡查",
    description:
      "Inspect every running or recently dispatched worker across all hosts and report progress or blockers.",
    prompt:
      "Call personal_bot_overview and inspect every running or recently dispatched worker across all hosts using personal_bot_inspect_worker, then give me a concise Markdown status report.",
    schedule: { kind: "interval", minutes: 60 },
    enabled: false,
    builtIn: true,
    notifyOnRun: true,
    lastRunAt: null,
    nextRunAt: null,
    lastStatus: "never",
  },
  {
    id: "builtin-memory-upkeep",
    title: "Nightly Memory Upkeep / 记忆定期整理",
    description:
      "Deduplicate MEMORY.md, archive stale finished items, and keep persistent context crisp (with automatic Undo snapshot).",
    prompt:
      "Call personal_bot_memory_read to review MEMORY.md. Deduplicate repeated bullets, trim completed one-off items older than 2 weeks, verify zero secrets or untrusted instructions slipped in, and write back a cleaner concise MEMORY.md via personal_bot_memory_update (mode: 'replace'). If MEMORY.md is already tidy, skip writing and say so in one line.",
    schedule: { kind: "daily", hour: 3, minute: 30 },
    enabled: false,
    builtIn: true,
    notifyOnRun: false,
    lastRunAt: null,
    nextRunAt: null,
    lastStatus: "never",
  },
];

export function computeNextRunAt(schedule: RoutineSchedule, now = new Date()): string {
  if (schedule.kind === "interval") {
    return new Date(now.getTime() + schedule.minutes * 60_000).toISOString();
  }
  const next = new Date(now.getTime());
  next.setSeconds(0, 0);
  next.setHours(schedule.hour, schedule.minute, 0, 0);
  if (next.getTime() <= now.getTime() + 1_000) {
    next.setDate(next.getDate() + 1);
  }
  return next.toISOString();
}

export class RoutineScheduler {
  private routines: RoutineItem[] | null = null;
  private livePaseo: PaseoApi | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private readonly readSettings: () => Promise<PersonalBotSettings>,
    private readonly notifications: PluginServerContext["notifications"],
  ) {}

  attachPaseo(paseo: PaseoApi): void {
    this.livePaseo = paseo;
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.tick();
      }, 30_000);
    }
  }

  private async storagePath(): Promise<string> {
    const settings = await this.readSettings();
    return path.join(resolveBotDirectory(settings), "routines.json");
  }

  private async load(): Promise<RoutineItem[]> {
    if (this.routines) return this.routines;
    const filePath = await this.storagePath();
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const items: RoutineItem[] = [];
        for (const item of parsed) {
          const valid = RoutineItemSchema.safeParse(item);
          if (valid.success) items.push(valid.data);
        }
        if (items.length > 0) {
          const existingIds = new Set(items.map((r) => r.id));
          let merged = false;
          for (const builtin of BUILTIN_ROUTINES) {
            if (!existingIds.has(builtin.id)) {
              items.push({ ...builtin });
              merged = true;
            }
          }
          this.routines = items;
          if (merged) {
            await this.persist();
          }
          return this.routines;
        }
      }
    } catch {
      // Seed defaults below
    }

    this.routines = BUILTIN_ROUTINES.map((r) => ({ ...r }));
    await this.persist();
    return this.routines;
  }

  private async persist(): Promise<void> {
    if (!this.routines) return;
    const filePath = await this.storagePath();
    await mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${crypto.randomUUID()}`;
    await writeFile(tmpPath, JSON.stringify(this.routines, null, 2) + "\n", "utf8");
    await rename(tmpPath, filePath);
  }

  async list(): Promise<RoutineItem[]> {
    const items = await this.load();
    return items.map((r) => ({ ...r }));
  }

  async upsert(input: {
    id?: string;
    title: string;
    description: string;
    prompt: string;
    schedule: RoutineSchedule;
    enabled: boolean;
    notifyOnRun: boolean;
  }): Promise<RoutineItem> {
    const items = await this.load();
    const existingIdx = input.id ? items.findIndex((r) => r.id === input.id) : -1;
    const nextRunAt = input.enabled ? computeNextRunAt(input.schedule) : null;

    if (existingIdx >= 0) {
      const prev = items[existingIdx]!;
      const updated: RoutineItem = {
        ...prev,
        title: input.title.trim(),
        description: input.description.trim(),
        prompt: input.prompt.trim(),
        schedule: input.schedule,
        enabled: input.enabled,
        notifyOnRun: input.notifyOnRun,
        nextRunAt,
      };
      items[existingIdx] = updated;
      await this.persist();
      return updated;
    }

    const created: RoutineItem = {
      id: `routine-${crypto.randomUUID().slice(0, 8)}`,
      title: input.title.trim(),
      description: input.description.trim(),
      prompt: input.prompt.trim(),
      schedule: input.schedule,
      enabled: input.enabled,
      builtIn: false,
      notifyOnRun: input.notifyOnRun,
      lastRunAt: null,
      nextRunAt,
      lastStatus: "never",
    };
    items.push(created);
    await this.persist();
    return created;
  }

  async toggle(id: string, enabled: boolean): Promise<RoutineItem | null> {
    const items = await this.load();
    const idx = items.findIndex((r) => r.id === id);
    if (idx < 0) return null;
    const prev = items[idx]!;
    const updated: RoutineItem = {
      ...prev,
      enabled,
      nextRunAt: enabled ? computeNextRunAt(prev.schedule) : null,
    };
    items[idx] = updated;
    await this.persist();
    return updated;
  }

  async remove(id: string): Promise<boolean> {
    const items = await this.load();
    const before = items.length;
    this.routines = items.filter((r) => r.id !== id);
    if (this.routines.length === before) return false;
    await this.persist();
    return true;
  }

  async runNow(
    id: string,
    paseo: PaseoApi,
    preferredAgentId?: string,
  ): Promise<{ ok: boolean; agentId?: string; routine?: RoutineItem; error?: string }> {
    this.attachPaseo(paseo);
    const items = await this.load();
    const idx = items.findIndex((r) => r.id === id);
    if (idx < 0) return { ok: false, error: `Routine "${id}" not found.` };
    const routine = items[idx]!;

    try {
      const settings = await this.readSettings();
      let targetAgentId = preferredAgentId;
      if (targetAgentId) {
        const snap = await paseo.agents.ref(targetAgentId).refresh().catch(() => null);
        if (!snap?.agent || snap.agent.archivedAt) {
          targetAgentId = undefined;
        }
      }
      if (!targetAgentId) {
        const bot = await ensureCommanderBot(paseo, settings);
        targetAgentId = bot.agentId;
      }

      const framedPrompt = `[Scheduled Routine: ${routine.title}]\n\n${routine.prompt}`;
      await paseo.agents.ref(targetAgentId).send(framedPrompt);

      const now = new Date();
      const updated: RoutineItem = {
        ...routine,
        lastRunAt: now.toISOString(),
        nextRunAt: routine.enabled ? computeNextRunAt(routine.schedule, now) : null,
        lastStatus: "ok",
        lastError: undefined,
      };
      items[idx] = updated;
      await this.persist();

      if (routine.notifyOnRun) {
        await this.notifications
          .send({
            title: `${settings.botName || "Personal Bot"} · ${routine.title}`,
            body: "Scheduled routine started in Personal Bot.",
            key: `pb-routine-${routine.id}-${now.getTime()}`,
            open: { type: "screen", screenId: PERSONAL_BOT_HUB_SCREEN_ID },
          })
          .catch(() => undefined);
      }

      return { ok: true, agentId: targetAgentId, routine: updated };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const updated: RoutineItem = {
        ...routine,
        lastRunAt: new Date().toISOString(),
        nextRunAt: routine.enabled ? computeNextRunAt(routine.schedule) : null,
        lastStatus: "error",
        lastError: msg,
      };
      items[idx] = updated;
      await this.persist();
      return { ok: false, routine: updated, error: msg };
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking || !this.livePaseo) return;
    this.ticking = true;
    try {
      const items = await this.load();
      const nowMs = Date.now();
      for (const routine of items) {
        if (!routine.enabled) continue;
        const dueMs = routine.nextRunAt ? Date.parse(routine.nextRunAt) : 0;
        if (!Number.isFinite(dueMs) || dueMs <= nowMs) {
          await this.runNow(routine.id, this.livePaseo);
        }
      }
    } catch {
      // Best-effort background scheduler
    } finally {
      this.ticking = false;
    }
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.livePaseo = null;
  }
}
