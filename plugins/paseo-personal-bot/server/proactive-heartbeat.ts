import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  HubWorkspaceItem,
  PersonalBotSettings,
} from "../shared/contracts";
import {
  buildMultiHostHubState,
  ensureCommanderBot,
  resolveCommanderThreadForProject,
} from "./bot-manager";
import type { MultiHostBridge } from "./host-bridge";
import { readProjects } from "./memory-store";

type PaseoApi = PluginHandlerContext["paseo"];

const DEFAULT_HEARTBEAT_STATE_PATH = path.join(
  os.homedir(),
  ".paseo",
  "personal-bot",
  "heartbeat-state.json",
);
const DEFAULT_CHECK_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_IDLE_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour idle before nudging open decisions
const DEFAULT_REMIND_COOLDOWN_MS = 4 * 60 * 60 * 1000; // cooldown when maxRemindersPerItem > 1
const DEFAULT_MAX_REMINDERS_PER_ITEM = 1; // remind once per open decision; never nag repeatedly

export interface ParsedDecisionItem {
  key: string;
  text: string;
}

interface TrackedDecisionState {
  text: string;
  firstSeenAt: number;
  lastRemindedAt: number | null;
  remindedCount: number;
}

interface HeartbeatPersistedState {
  decisions: Record<string, TrackedDecisionState>;
  investigatedErrors: Record<string, number>;
}

export interface HeartbeatHubSnapshot {
  bot: {
    agentId: string;
    status: string;
  } | null;
  botUpdatedAtMs?: number | null;
  workspaces: HubWorkspaceItem[];
}

export interface FailedWorkerSignal {
  hostId: string;
  hostLabel: string;
  workspaceId: string;
  workspaceName: string;
  projectName?: string | null;
  agentId: string;
  title: string;
  updatedAt: string;
  signature: string;
}

export interface HeartbeatTickResult {
  triggered: boolean;
  reason?: "stale_decisions" | "failed_workers" | "combined";
  staleDecisions: ParsedDecisionItem[];
  failedWorkers: FailedWorkerSignal[];
}

export interface ProactiveHeartbeatOptions {
  statePath?: string;
  projectsBaseDir?: string;
  checkIntervalMs?: number;
  idleThresholdMs?: number;
  remindCooldownMs?: number;
  maxRemindersPerItem?: number;
  now?: () => number;
  readHub?: (
    paseo: PaseoApi,
    settings: PersonalBotSettings,
  ) => Promise<HeartbeatHubSnapshot>;
  sendWakePrompt?: (
    paseo: PaseoApi,
    settings: PersonalBotSettings,
    botAgentId: string,
    prompt: string,
  ) => Promise<void>;
  resolveProjectBotAgentId?: (
    paseo: PaseoApi,
    settings: PersonalBotSettings,
    projectName: string,
    fallbackBotAgentId: string,
  ) => Promise<string | null>;
  /**
   * Optional ownership predicate. Only Vesper-managed / handed-off sessions are eligible for
   * proactive failed-worker triage; direct user sessions stay completely silent.
   */
  isManagedSession?: (hostId: string, agentId: string) => boolean;
}

const PLACEHOLDER_RE =
  /^\(?\s*(?:none|nothing|empty|暂无|无|目前没有|no open decisions)/i;

/**
 * Extracts a stable semantic anchor for a `Needs Your Call` bullet so routine
 * `PROJECTS.md` wording/metric updates (e.g. "347 commits" -> "351 commits") do NOT
 * change the decision hash and trigger duplicate heartbeat reminders.
 */
function extractDecisionAnchor(text: string): string {
  const boldLead = text.match(/^\*\*([^*]{3,160})\*\*/);
  let anchor = boldLead ? boldLead[1]! : text;

  if (!boldLead) {
    // Strip parenthetical paseo:// agent links before splitting on title separator
    const withoutAgentParens = anchor.replace(
      /[（(]\s*\[[^\]]+\]\(paseo:\/\/[^)\s]+\)\s*[）)]/g,
      "",
    );
    const colonIdx = withoutAgentParens.search(/[:：]/);
    if (colonIdx >= 4 && colonIdx <= 120) {
      anchor = withoutAgentParens.slice(0, colonIdx);
    } else {
      anchor = withoutAgentParens;
    }
  }

  return anchor
    .replace(/\[([^\]]+)\]\((?:paseo|https?|file):\/\/[^)\s]+\)/g, "$1")
    .replace(/paseo:\/\/[^\s)]+/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Parses top-level bullets under `## Needs Your Call` (or Chinese alias `## 待拍板`)
 * in PROJECTS.md, ignoring empty placeholders.
 */
export function parsePendingDecisionsFromProjects(markdown: string): ParsedDecisionItem[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let inSection = false;
  const items: ParsedDecisionItem[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^##\s+/.test(trimmed)) {
      const heading = trimmed.replace(/^##\s+/, "").trim().toLowerCase();
      inSection =
        heading.includes("needs your call") ||
        heading.includes("待拍板") ||
        heading.includes("pending decision");
      continue;
    }
    if (!inSection) continue;
    // Match top-level markdown bullets only (not indented sub-notes)
    const bulletMatch = rawLine.match(/^\s{0,1}[-*]\s+(.+)$/);
    if (!bulletMatch) continue;
    const text = bulletMatch[1]!.trim();
    if (!text || PLACEHOLDER_RE.test(text)) continue;

    const normalized = extractDecisionAnchor(text);
    const key = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
    items.push({ key, text });
  }

  return items;
}

export function buildProactiveHeartbeatPrompt(input: {
  staleDecisions: readonly ParsedDecisionItem[];
  failedWorkers: readonly FailedWorkerSignal[];
  idleMinutes: number;
}): string {
  const lines: string[] = [
    "[Proactive Chief-of-Staff Heartbeat · Tiered Autonomy]",
  ];

  if (input.failedWorkers.length > 0) {
    lines.push("", "Uninvestigated Error Sessions:");
    for (const w of input.failedWorkers) {
      const link = `[${w.workspaceName} · ${w.agentId.slice(0, 8)}](paseo://agent/${w.hostId}/${w.agentId})`;
      lines.push(
        `- ${link} on ${w.hostLabel} (workspaceId: ${w.workspaceId}, agentId: ${w.agentId}, title: ${w.title}, updatedAt: ${w.updatedAt})`,
      );
    }
  }

  if (input.staleDecisions.length > 0) {
    lines.push(
      "",
      `Open items under PROJECTS.md -> Needs Your Call (idle >= ${input.idleMinutes} min):`,
    );
    for (const d of input.staleDecisions) {
      lines.push(`- ${d.text}`);
    }
  }

  lines.push(
    "",
    "Instructions (follow Tiered Autonomy strictly — ZERO nagging, ZERO unauthorized side effects):",
    "1. Autonomous Read-Only Actions (DO IT NOW without asking): for any error session above or any item that only needs read-only verification (checking Bore/GPU job status, reading logs, checking issue/ticket updates, inspecting worker output via personal_bot_inspect_worker), investigate autonomously right now and update PROJECTS.md with the verified facts. Always inspect the relevant live session(s) first — the user may have already resolved the item directly inside that session.",
    "2. High-Impact / Side-Effect Decisions (NEVER execute unilaterally): for production rollouts, full scaling, batch restarts, code pushes, or external messages, verify preconditions read-only if helpful, then present a crisp Elevator Brief (<= 6–8 lines in the user's language) with concrete Option A (Recommended) / Option B so the user can approve in one short reply.",
    "3. If everything turns out to be already resolved or needs zero user action after your read-only check, update PROJECTS.md silently and leave just a 1–2 line note.",
  );

  return lines.join("\n");
}

/**
 * Zero-config Chief-of-Staff heartbeat:
 * - Zero LLM calls when nothing needs attention.
 * - Wakes Personal Bot only when:
 *   (a) PROJECTS.md has unresolved `## Needs Your Call` items AND both the item and Personal Bot
 *       have been idle for >= 1 hour (with a 4h cooldown & max 2 nudges per unchanged item), OR
 *   (b) A Vesper-managed (dispatched or handed-off) worker across any online host entered `failed`
 *       (`error`) state and has not yet been investigated.
 */
export class ProactiveHeartbeat {
  private livePaseo: PaseoApi | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private disposed = false;

  private readonly statePath: string;
  private readonly projectsBaseDir?: string;
  private readonly checkIntervalMs: number;
  private readonly idleThresholdMs: number;
  private readonly remindCooldownMs: number;
  private readonly maxRemindersPerItem: number;
  private readonly nowFn: () => number;
  private readonly readHubFn: (
    paseo: PaseoApi,
    settings: PersonalBotSettings,
  ) => Promise<HeartbeatHubSnapshot>;
  private readonly sendWakePromptFn: (
    paseo: PaseoApi,
    settings: PersonalBotSettings,
    botAgentId: string,
    prompt: string,
  ) => Promise<void>;
  private readonly resolveProjectBotAgentIdFn: (
    paseo: PaseoApi,
    settings: PersonalBotSettings,
    projectName: string,
    fallbackBotAgentId: string,
  ) => Promise<string | null>;
  private readonly isManagedSessionFn: ((hostId: string, agentId: string) => boolean) | null;

  constructor(
    private readonly readSettings: () => Promise<PersonalBotSettings>,
    private readonly bridge: MultiHostBridge,
    options?: ProactiveHeartbeatOptions,
  ) {
    this.statePath = options?.statePath ?? DEFAULT_HEARTBEAT_STATE_PATH;
    this.projectsBaseDir = options?.projectsBaseDir;
    this.checkIntervalMs = options?.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.idleThresholdMs = options?.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS;
    this.remindCooldownMs = options?.remindCooldownMs ?? DEFAULT_REMIND_COOLDOWN_MS;
    this.maxRemindersPerItem = options?.maxRemindersPerItem ?? DEFAULT_MAX_REMINDERS_PER_ITEM;
    this.nowFn = options?.now ?? (() => Date.now());
    this.readHubFn =
      options?.readHub ??
      (async (paseo, settings) => {
        const hub = await buildMultiHostHubState(paseo, this.bridge, settings);
        let botUpdatedAtMs: number | null = null;
        let anyThreadRunning = false;
        const threadIds = hub.botChats.length > 0
          ? hub.botChats
          : hub.bot
            ? [{ agentId: hub.bot.agentId, status: hub.bot.status, updatedAt: "", lastMessageAt: null }]
            : [];
        for (const th of threadIds) {
          const thStatus = String(th.status ?? "");
          if (thStatus === "running" || thStatus === "initializing" || thStatus === "waiting") {
            anyThreadRunning = true;
          }
          const rawTs = th.lastMessageAt || th.updatedAt;
          if (typeof rawTs === "string" && rawTs) {
            const parsed = Date.parse(rawTs);
            if (!Number.isNaN(parsed)) {
              botUpdatedAtMs = botUpdatedAtMs === null ? parsed : Math.max(botUpdatedAtMs, parsed);
            }
          }
        }
        if (botUpdatedAtMs === null && hub.bot?.agentId) {
          const snap = await paseo.agents.ref(hub.bot.agentId).refresh().catch(() => null);
          const rawTs = snap?.agent?.updatedAt;
          if (typeof rawTs === "string") {
            const parsed = Date.parse(rawTs);
            if (!Number.isNaN(parsed)) botUpdatedAtMs = parsed;
          }
        }
        return {
          bot: hub.bot
            ? {
                agentId: hub.bot.agentId,
                status: anyThreadRunning ? "running" : hub.bot.status,
              }
            : null,
          botUpdatedAtMs,
          workspaces: hub.workspaces,
        };
      });
    this.sendWakePromptFn =
      options?.sendWakePrompt ??
      (async (paseo, settings, botAgentId, prompt) => {
        let targetId = botAgentId;
        const snap = await paseo.agents.ref(targetId).refresh().catch(() => null);
        if (!snap?.agent || snap.agent.archivedAt) {
          const ensured = await ensureCommanderBot(paseo, settings);
          targetId = ensured.agentId;
        }
        await paseo.agents.ref(targetId).send(prompt);
      });
    this.resolveProjectBotAgentIdFn =
      options?.resolveProjectBotAgentId ??
      (async (paseo, settings, projectName, fallbackBotAgentId) => {
        const routed = await resolveCommanderThreadForProject(
          paseo,
          settings,
          projectName,
          fallbackBotAgentId,
        ).catch(() => null);
        return routed?.agentId ?? null;
      });
    this.isManagedSessionFn = options?.isManagedSession ?? null;
  }

  attachPaseo(paseo: PaseoApi): void {
    if (this.disposed) return;
    this.livePaseo = paseo;
    this.ensureTimer();
  }

  private ensureTimer(): void {
    if (this.disposed || this.timer || this.checkIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      if (this.disposed || this.running || !this.livePaseo) return;
      void this.tick();
    }, this.checkIntervalMs);
  }

  private async loadState(): Promise<HeartbeatPersistedState> {
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<HeartbeatPersistedState>;
      return {
        decisions: parsed?.decisions && typeof parsed.decisions === "object" ? parsed.decisions : {},
        investigatedErrors:
          parsed?.investigatedErrors && typeof parsed.investigatedErrors === "object"
            ? parsed.investigatedErrors
            : {},
      };
    } catch {
      return { decisions: {}, investigatedErrors: {} };
    }
  }

  private async saveState(state: HeartbeatPersistedState): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.statePath}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, this.statePath);
    } catch {
      // Best-effort persistence
    }
  }

  async tick(): Promise<HeartbeatTickResult> {
    if (this.disposed || this.running || !this.livePaseo) {
      return { triggered: false, staleDecisions: [], failedWorkers: [] };
    }
    this.running = true;
    try {
      const settings = await this.readSettings();
      if (!settings.autoWakeCommander) {
        return { triggered: false, staleDecisions: [], failedWorkers: [] };
      }

      const [projectsSnap, hub, state] = await Promise.all([
        readProjects(this.projectsBaseDir).catch(() => null),
        this.readHubFn(this.livePaseo, settings).catch(() => null),
        this.loadState(),
      ]);

      if (!hub?.bot?.agentId) {
        return { triggered: false, staleDecisions: [], failedWorkers: [] };
      }

      // Never interrupt Personal Bot while it is actively mid-turn
      const botStatus = String(hub.bot.status ?? "");
      if (botStatus === "running" || botStatus === "initializing" || botStatus === "waiting") {
        return { triggered: false, staleDecisions: [], failedWorkers: [] };
      }

      const now = this.nowFn();
      let stateMutated = false;

      // 1. Track & evaluate open `Needs Your Call` items in PROJECTS.md
      const currentDecisions = projectsSnap
        ? parsePendingDecisionsFromProjects(projectsSnap.content)
        : [];
      const activeDecisionKeys = new Set(currentDecisions.map((d) => d.key));

      // Prune resolved decisions so re-adding a similar item later starts fresh
      for (const oldKey of Object.keys(state.decisions)) {
        if (!activeDecisionKeys.has(oldKey)) {
          delete state.decisions[oldKey];
          stateMutated = true;
        }
      }

      const botIdleMs =
        typeof hub.botUpdatedAtMs === "number"
          ? Math.max(0, now - hub.botUpdatedAtMs)
          : this.idleThresholdMs;
      const staleDecisions: ParsedDecisionItem[] = [];

      for (const item of currentDecisions) {
        let tracked = state.decisions[item.key];
        if (!tracked) {
          tracked = {
            text: item.text,
            firstSeenAt: now,
            lastRemindedAt: null,
            remindedCount: 0,
          };
          state.decisions[item.key] = tracked;
          stateMutated = true;
        }

        const itemAgeMs = Math.max(0, now - tracked.firstSeenAt);
        const sinceLastRemindMs =
          tracked.lastRemindedAt !== null ? Math.max(0, now - tracked.lastRemindedAt) : Infinity;

        if (
          itemAgeMs >= this.idleThresholdMs &&
          botIdleMs >= this.idleThresholdMs &&
          tracked.remindedCount < this.maxRemindersPerItem &&
          sinceLastRemindMs >= this.remindCooldownMs
        ) {
          staleDecisions.push(item);
        }
      }

      // 2. Scan for uninvestigated failed/error Vesper-managed workers across all hosts.
      // Unmanaged / direct user sessions are strictly ignored so Vesper is never interrupted by
      // errors in sessions the user is driving directly.
      const activeErrorSignatures = new Set<string>();
      const failedWorkers: FailedWorkerSignal[] = [];

      for (const ws of hub.workspaces) {
        for (const ag of ws.agents ?? []) {
          if (ag.status !== "failed") continue;
          const managed = this.isManagedSessionFn
            ? this.isManagedSessionFn(ws.hostId, ag.agentId)
            : Boolean(ag.isDispatched);
          if (!managed) continue;
          const sig = `${ws.hostId}:${ag.agentId}@${ag.updatedAt}`;
          activeErrorSignatures.add(sig);
          if (!(sig in state.investigatedErrors)) {
            failedWorkers.push({
              hostId: ws.hostId,
              hostLabel: ws.hostLabel,
              workspaceId: ws.id,
              workspaceName: ws.title,
              projectName: ws.projectName || null,
              agentId: ag.agentId,
              title: ag.title || ws.title,
              updatedAt: ag.updatedAt,
              signature: sig,
            });
          }
        }
      }

      // Prune old error signatures older than 7 days that are no longer active
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      for (const [sig, ts] of Object.entries(state.investigatedErrors)) {
        if (!activeErrorSignatures.has(sig) && now - ts > sevenDaysMs) {
          delete state.investigatedErrors[sig];
          stateMutated = true;
        }
      }

      if (staleDecisions.length === 0 && failedWorkers.length === 0) {
        if (stateMutated) {
          await this.saveState(state);
        }
        return { triggered: false, staleDecisions: [], failedWorkers: [] };
      }

      const idleMinutes = Math.max(1, Math.round(this.idleThresholdMs / 60_000));
      // Route failed workers to their matching project threads while keeping global
      // Needs Your Call reminders in the Inbox (general) thread.
      const deliveries = new Map<
        string,
        { staleDecisions: ParsedDecisionItem[]; failedWorkers: FailedWorkerSignal[] }
      >();
      const pushDelivery = (
        targetAgentId: string,
        patch: { decision?: ParsedDecisionItem; failedWorker?: FailedWorkerSignal },
      ) => {
        let bucket = deliveries.get(targetAgentId);
        if (!bucket) {
          bucket = { staleDecisions: [], failedWorkers: [] };
          deliveries.set(targetAgentId, bucket);
        }
        if (patch.decision) bucket.staleDecisions.push(patch.decision);
        if (patch.failedWorker) bucket.failedWorkers.push(patch.failedWorker);
      };

      for (const d of staleDecisions) {
        pushDelivery(hub.bot.agentId, { decision: d });
      }
      for (const fw of failedWorkers) {
        let targetId = hub.bot.agentId;
        if (fw.projectName) {
          const routedId = await this.resolveProjectBotAgentIdFn(
            this.livePaseo,
            settings,
            fw.projectName,
            hub.bot.agentId,
          ).catch(() => null);
          if (routedId) targetId = routedId;
        }
        pushDelivery(targetId, { failedWorker: fw });
      }

      const deliveredDecisions: ParsedDecisionItem[] = [];
      const deliveredWorkers: FailedWorkerSignal[] = [];

      for (const [targetAgentId, bucket] of deliveries.entries()) {
        const prompt = buildProactiveHeartbeatPrompt({
          staleDecisions: bucket.staleDecisions,
          failedWorkers: bucket.failedWorkers,
          idleMinutes,
        });
        try {
          await this.sendWakePromptFn(this.livePaseo, settings, targetAgentId, prompt);
          deliveredDecisions.push(...bucket.staleDecisions);
          deliveredWorkers.push(...bucket.failedWorkers);
        } catch {
          // Keep failed delivery un-marked so next heartbeat retries cleanly
        }
      }

      if (deliveredDecisions.length === 0 && deliveredWorkers.length === 0) {
        if (stateMutated) {
          await this.saveState(state);
        }
        return { triggered: false, staleDecisions: [], failedWorkers: [] };
      }

      for (const item of deliveredDecisions) {
        const tracked = state.decisions[item.key];
        if (tracked) {
          tracked.lastRemindedAt = now;
          tracked.remindedCount += 1;
        }
      }
      for (const fw of deliveredWorkers) {
        state.investigatedErrors[fw.signature] = now;
      }
      await this.saveState(state);

      const reason =
        deliveredDecisions.length > 0 && deliveredWorkers.length > 0
          ? "combined"
          : deliveredDecisions.length > 0
            ? "stale_decisions"
            : "failed_workers";

      return {
        triggered: true,
        reason,
        staleDecisions: deliveredDecisions,
        failedWorkers: deliveredWorkers,
      };
    } finally {
      this.running = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.livePaseo = null;
  }
}
