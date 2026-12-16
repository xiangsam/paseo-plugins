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
const DEFAULT_MAX_ARCHIVE_CANDIDATES_PER_TICK = 5;
const DEFAULT_ARCHIVE_REEVAL_PASS2_MS = 18 * 60 * 60 * 1000; // re-review kept workers next day (~18h)
const DEFAULT_ARCHIVE_REEVAL_PASS3_MS = 48 * 60 * 60 * 1000; // final aging re-review (+48h)
const DEFAULT_MAX_ARCHIVE_REVIEWS_PER_SIGNATURE = 3;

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

interface ArchiveEvaluationRecord {
  lastEvaluatedAt: number;
  count: number;
}

type PersistedArchiveEvaluation = number | ArchiveEvaluationRecord;

interface HeartbeatPersistedState {
  decisions: Record<string, TrackedDecisionState>;
  investigatedErrors: Record<string, number>;
  evaluatedArchives: Record<string, PersistedArchiveEvaluation>;
}

function normalizeArchiveEvaluation(
  raw: PersistedArchiveEvaluation | undefined,
): ArchiveEvaluationRecord | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return { lastEvaluatedAt: raw, count: 1 };
  }
  if (
    raw &&
    typeof raw === "object" &&
    typeof raw.lastEvaluatedAt === "number" &&
    Number.isFinite(raw.lastEvaluatedAt)
  ) {
    const count =
      typeof raw.count === "number" && Number.isFinite(raw.count) && raw.count >= 1
        ? Math.floor(raw.count)
        : 1;
    return { lastEvaluatedAt: raw.lastEvaluatedAt, count };
  }
  return null;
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

export interface ArchiveCandidateSignal {
  hostId: string;
  hostLabel: string;
  workspaceId: string;
  workspaceName: string;
  projectName?: string | null;
  agentId: string;
  title: string;
  updatedAt: string;
  idleMinutes: number;
  reportedAt?: number | null;
  /** 1 = initial cooling-off review; 2+ = aging re-review after remaining untouched >= 18h+. */
  reviewPass?: number;
  signature: string;
}

export interface HeartbeatTickResult {
  triggered: boolean;
  reason?: "stale_decisions" | "failed_workers" | "archive_review" | "combined";
  staleDecisions: ParsedDecisionItem[];
  failedWorkers: FailedWorkerSignal[];
  archiveCandidates: ArchiveCandidateSignal[];
}

export interface ProactiveHeartbeatOptions {
  statePath?: string;
  projectsBaseDir?: string;
  checkIntervalMs?: number;
  idleThresholdMs?: number;
  remindCooldownMs?: number;
  maxRemindersPerItem?: number;
  maxArchiveCandidatesPerTick?: number;
  archiveReevalPass2Ms?: number;
  archiveReevalPass3Ms?: number;
  maxArchiveReviewsPerSignature?: number;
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
   * Optional silent background housekeeper agent resolver for delayed autonomous archive
   * sweeps. When provided, archive candidates execute inside this dedicated invisible session
   * so routine cleanup NEVER pollutes user Threads / Inbox or eats project-thread context.
   */
  resolveArchiveAgentId?: (
    paseo: PaseoApi,
    settings: PersonalBotSettings,
  ) => Promise<string | null>;
  /**
   * Optional ownership predicate. Only Vesper-managed / handed-off sessions are eligible for
   * proactive failed-worker triage; direct user sessions stay completely silent.
   */
  isManagedSession?: (hostId: string, agentId: string) => boolean;
  /**
   * Optional deterministic eligibility gate for deferred autonomous archive review.
   * Only Vesper-dispatched, un-taken-over, cleanly idle & reported sessions past the
   * configured cooling-off delay should return `{ eligible: true }`.
   */
  checkArchiveCandidate?: (input: {
    hostId: string;
    agentId: string;
    isDispatched: boolean;
    status: string;
    updatedAt: string;
    lastUserMessageAt?: string | null;
    delayMs: number;
    nowMs: number;
  }) => { eligible: boolean; reportedAt?: number | null; idleMinutes?: number };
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
  archiveCandidates?: readonly ArchiveCandidateSignal[];
  idleMinutes: number;
}): string {
  const archiveCandidates = input.archiveCandidates ?? [];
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

  if (archiveCandidates.length > 0) {
    lines.push(
      "",
      "Completed Vesper Worker Sessions Eligible for Autonomous Archive Review (un-taken-over & quiet past grace period):",
    );
    for (const c of archiveCandidates) {
      const link = `[${c.title}](paseo://agent/${c.hostId}/${c.agentId})`;
      const pass = c.reviewPass ?? 1;
      const idleLabel =
        c.idleMinutes >= 120
          ? `~${Math.round((c.idleMinutes / 60) * 10) / 10}h`
          : `~${c.idleMinutes}m`;
      const passTag =
        pass >= 2 ? ` [Re-review #${pass} · untouched ${idleLabel} — default to ARCHIVE unless user takeover or unmerged edits]` : "";
      lines.push(
        `- ${link} on ${c.hostLabel} / ${c.workspaceName} (hostId: ${c.hostId}, workspaceId: ${c.workspaceId}, agentId: ${c.agentId}, idle: ${idleLabel}, updatedAt: ${c.updatedAt})${passTag}`,
      );
    }
  }

  lines.push(
    "",
    "Instructions (follow Tiered Autonomy strictly — ZERO nagging, ZERO unauthorized side effects):",
  );

  let step = 1;
  if (input.failedWorkers.length > 0 || input.staleDecisions.length > 0) {
    lines.push(
      `${step}. Autonomous Read-Only Actions (DO IT NOW without asking): for any error session above or any item that only needs read-only verification (checking Bore/GPU job status, reading logs, checking issue/ticket updates, inspecting worker output via personal_bot_inspect_worker), investigate autonomously right now and update PROJECTS.md with the verified facts. Always inspect the relevant live session(s) first — the user may have already resolved the item directly inside that session.`,
    );
    step++;
    lines.push(
      `${step}. High-Impact / Side-Effect Decisions (NEVER execute unilaterally): for production rollouts, full scaling, batch restarts, code pushes, or external messages, verify preconditions read-only if helpful, then present a crisp Elevator Brief (<= 6–8 lines in the user's language) with concrete Option A (Recommended) / Option B so the user can approve in one short reply.`,
    );
    step++;
  }

  if (archiveCandidates.length > 0) {
    const hasAgingCandidates = archiveCandidates.some((c) => (c.reviewPass ?? 1) >= 2);
    lines.push(
      `${step}. Autonomous Delayed Archive Review (CRITICAL — keep workspaces tidy without losing active/unpersisted work; archiving in Paseo is non-destructive and reversible via Archived History):`,
      "   - For EVERY candidate above, you MUST call personal_bot_inspect_worker({ host, agentId, messageLimit: 4, maxChars: 6000 }) FIRST. NEVER decide from title, age, or memory alone.",
      "   - Takeover Check: if the recent messages show the user chatted directly inside that worker session (taking over from Vesper), KEEP it immediately (do NOT archive).",
      "   - Detail-Loss & Rich-Report Check (Pass 1 fresh candidates): KEEP temporarily ONLY if the worker contains unmerged local code edits, unresolved errors/open blocking questions, OR a uniquely rich plan/review/comparison that has NOT been saved to any file/report/iWiki/PR AND has NOT been superseded by newer work. If the deliverable IS already saved to a report file (e.g. COMPARE_REPORT.md), iWiki page, PROJECTS.md, or merged/superseded by later milestones, ARCHIVE it now.",
      ...(hasAgingCandidates
        ? [
            "   - Aging Re-Review Policy (Pass 2+ `[Re-review #2+]` candidates untouched for >= 18h–72h+): The user has NOT opened or interacted with these Vesper tabs since the prior review. Default bias flips strongly to ARCHIVE — archive them via personal_bot_archive_agent({ host, agentId, autonomous: true }) UNLESS the transcript proves direct user takeover or unmerged local git edits / active unresolved blockers. If any still-useful takeaway wasn't recorded in PROJECTS.md yet, note 1 concise line in PROJECTS.md and archive the tab.",
          ]
        : []),
      "   - Archive cleanly via personal_bot_archive_agent({ host, agentId, autonomous: true }) (archiving the last remaining Agent Tab in a workspace automatically cascades to archive the empty parent workspace), and silently tidy any dead link in PROJECTS.md via personal_bot_projects_read / personal_bot_projects_update.",
      "   - Crisp Zero-Nag Note: reply in 1–3 ultra-short lines in the user's language listing what you archived and/or why a candidate was kept. NEVER ask for confirmation and NEVER add archive-review notes to PROJECTS.md -> Needs Your Call.",
    );
    step++;
  }

  if (input.failedWorkers.length > 0 || input.staleDecisions.length > 0) {
    lines.push(
      `${step}. If everything turns out to be already resolved or needs zero user action after your read-only check, update PROJECTS.md silently and leave just a 1–2 line note.`,
    );
  }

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
  private readonly maxArchiveCandidatesPerTick: number;
  private readonly archiveReevalPass2Ms: number;
  private readonly archiveReevalPass3Ms: number;
  private readonly maxArchiveReviewsPerSignature: number;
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
  private readonly resolveArchiveAgentIdFn:
    | ((paseo: PaseoApi, settings: PersonalBotSettings) => Promise<string | null>)
    | null;
  private readonly isManagedSessionFn: ((hostId: string, agentId: string) => boolean) | null;
  private readonly checkArchiveCandidateFn:
    | ((input: {
        hostId: string;
        agentId: string;
        isDispatched: boolean;
        status: string;
        updatedAt: string;
        lastUserMessageAt?: string | null;
        delayMs: number;
        nowMs: number;
      }) => { eligible: boolean; reportedAt?: number | null; idleMinutes?: number })
    | null;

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
    this.maxArchiveCandidatesPerTick =
      options?.maxArchiveCandidatesPerTick ?? DEFAULT_MAX_ARCHIVE_CANDIDATES_PER_TICK;
    this.archiveReevalPass2Ms =
      options?.archiveReevalPass2Ms ?? DEFAULT_ARCHIVE_REEVAL_PASS2_MS;
    this.archiveReevalPass3Ms =
      options?.archiveReevalPass3Ms ?? DEFAULT_ARCHIVE_REEVAL_PASS3_MS;
    this.maxArchiveReviewsPerSignature =
      options?.maxArchiveReviewsPerSignature ?? DEFAULT_MAX_ARCHIVE_REVIEWS_PER_SIGNATURE;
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
    this.resolveArchiveAgentIdFn = options?.resolveArchiveAgentId ?? null;
    this.isManagedSessionFn = options?.isManagedSession ?? null;
    this.checkArchiveCandidateFn = options?.checkArchiveCandidate ?? null;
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
        evaluatedArchives:
          parsed?.evaluatedArchives && typeof parsed.evaluatedArchives === "object"
            ? parsed.evaluatedArchives
            : {},
      };
    } catch {
      return { decisions: {}, investigatedErrors: {}, evaluatedArchives: {} };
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
      return { triggered: false, staleDecisions: [], failedWorkers: [], archiveCandidates: [] };
    }
    this.running = true;
    try {
      const settings = await this.readSettings();
      if (!settings.autoWakeCommander) {
        return { triggered: false, staleDecisions: [], failedWorkers: [], archiveCandidates: [] };
      }

      const [projectsSnap, hub, state] = await Promise.all([
        readProjects(this.projectsBaseDir).catch(() => null),
        this.readHubFn(this.livePaseo, settings).catch(() => null),
        this.loadState(),
      ]);

      if (!hub?.bot?.agentId) {
        return { triggered: false, staleDecisions: [], failedWorkers: [], archiveCandidates: [] };
      }

      const botStatus = String(hub.bot.status ?? "");
      const botIsBusy =
        botStatus === "running" || botStatus === "initializing" || botStatus === "waiting";
      // If we don't have an independent background housekeeper, skip the whole tick while
      // Personal Bot is actively streaming so we never interrupt a live commander turn.
      if (botIsBusy && !this.resolveArchiveAgentIdFn) {
        return { triggered: false, staleDecisions: [], failedWorkers: [], archiveCandidates: [] };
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

      // 3. Scan for completed, un-taken-over Vesper-dispatched workers past the cooling-off delay
      // so Vesper can inspect their actual output and autonomously archive ones with no omitted
      // detailed plans/reports worth reading directly.
      const activeArchiveSignatures = new Set<string>();
      const archiveCandidates: ArchiveCandidateSignal[] = [];
      const autoArchiveEnabled = settings.autoArchiveCompletedWorkers !== false;
      const archiveDelayMs = Math.max(1, settings.autoArchiveDelayHours ?? 2) * 60 * 60 * 1000;

      if (autoArchiveEnabled) {
        for (const ws of hub.workspaces) {
          for (const ag of ws.agents ?? []) {
            if (!ag.isDispatched || ag.status !== "idle") continue;
            const sig = `${ws.hostId}:${ag.agentId}@${ag.updatedAt}`;
            activeArchiveSignatures.add(sig);
            const prevEval = normalizeArchiveEvaluation(state.evaluatedArchives[sig]);
            let reviewPass = 1;
            if (prevEval) {
              if (prevEval.count >= this.maxArchiveReviewsPerSignature) continue;
              const waitMs =
                prevEval.count === 1 ? this.archiveReevalPass2Ms : this.archiveReevalPass3Ms;
              if (now - prevEval.lastEvaluatedAt < waitMs) continue;
              reviewPass = prevEval.count + 1;
            }

            let eligibility: { eligible: boolean; reportedAt?: number | null; idleMinutes?: number };
            if (this.checkArchiveCandidateFn) {
              eligibility = this.checkArchiveCandidateFn({
                hostId: ws.hostId,
                agentId: ag.agentId,
                isDispatched: Boolean(ag.isDispatched),
                status: ag.status,
                updatedAt: ag.updatedAt,
                lastUserMessageAt: ag.lastUserMessageAt ?? null,
                delayMs: archiveDelayMs,
                nowMs: now,
              });
            } else {
              const managedOk = this.isManagedSessionFn
                ? this.isManagedSessionFn(ws.hostId, ag.agentId)
                : true;
              const updatedAtMs = Date.parse(ag.updatedAt);
              const idleMs = Number.isFinite(updatedAtMs) ? Math.max(0, now - updatedAtMs) : 0;
              eligibility = {
                eligible: managedOk && Number.isFinite(updatedAtMs) && idleMs >= archiveDelayMs,
                idleMinutes: Math.max(1, Math.round(idleMs / 60_000)),
              };
            }

            if (!eligibility.eligible) continue;
            archiveCandidates.push({
              hostId: ws.hostId,
              hostLabel: ws.hostLabel,
              workspaceId: ws.id,
              workspaceName: ws.title,
              projectName: ws.projectName || null,
              agentId: ag.agentId,
              title: ag.title || ws.title,
              updatedAt: ag.updatedAt,
              idleMinutes: eligibility.idleMinutes ?? Math.round(archiveDelayMs / 60_000),
              reportedAt: eligibility.reportedAt ?? null,
              reviewPass,
              signature: sig,
            });
          }
        }
      }

      // Oldest completed candidates first, capped per tick to avoid bursty prompts on first rollout
      archiveCandidates.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
      const cappedArchiveCandidates = archiveCandidates.slice(
        0,
        Math.max(1, this.maxArchiveCandidatesPerTick),
      );

      // Prune old error & archive-review signatures older than 7 days that are no longer active
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      for (const [sig, ts] of Object.entries(state.investigatedErrors)) {
        if (!activeErrorSignatures.has(sig) && now - ts > sevenDaysMs) {
          delete state.investigatedErrors[sig];
          stateMutated = true;
        }
      }
      for (const [sig, rawEval] of Object.entries(state.evaluatedArchives)) {
        const parsed = normalizeArchiveEvaluation(rawEval);
        const ts = parsed?.lastEvaluatedAt ?? 0;
        if (!activeArchiveSignatures.has(sig) && now - ts > sevenDaysMs) {
          delete state.evaluatedArchives[sig];
          stateMutated = true;
        }
      }

      if (
        staleDecisions.length === 0 &&
        failedWorkers.length === 0 &&
        cappedArchiveCandidates.length === 0
      ) {
        if (stateMutated) {
          await this.saveState(state);
        }
        return { triggered: false, staleDecisions: [], failedWorkers: [], archiveCandidates: [] };
      }

      const idleMinutes = Math.max(1, Math.round(this.idleThresholdMs / 60_000));
      // Route failed workers & archive review candidates to their matching project threads while
      // keeping global Needs Your Call reminders in the Inbox (general) thread.
      const deliveries = new Map<
        string,
        {
          staleDecisions: ParsedDecisionItem[];
          failedWorkers: FailedWorkerSignal[];
          archiveCandidates: ArchiveCandidateSignal[];
        }
      >();
      const pushDelivery = (
        targetAgentId: string,
        patch: {
          decision?: ParsedDecisionItem;
          failedWorker?: FailedWorkerSignal;
          archiveCandidate?: ArchiveCandidateSignal;
        },
      ) => {
        let bucket = deliveries.get(targetAgentId);
        if (!bucket) {
          bucket = { staleDecisions: [], failedWorkers: [], archiveCandidates: [] };
          deliveries.set(targetAgentId, bucket);
        }
        if (patch.decision) bucket.staleDecisions.push(patch.decision);
        if (patch.failedWorker) bucket.failedWorkers.push(patch.failedWorker);
        if (patch.archiveCandidate) bucket.archiveCandidates.push(patch.archiveCandidate);
      };

      for (const d of staleDecisions) {
        if (botIsBusy) continue;
        pushDelivery(hub.bot.agentId, { decision: d });
      }
      for (const fw of failedWorkers) {
        if (botIsBusy) continue;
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
      if (cappedArchiveCandidates.length > 0) {
        if (this.resolveArchiveAgentIdFn) {
          const housekeeperId = await this.resolveArchiveAgentIdFn(
            this.livePaseo,
            settings,
          ).catch(() => null);
          if (housekeeperId) {
            for (const ac of cappedArchiveCandidates) {
              pushDelivery(housekeeperId, { archiveCandidate: ac });
            }
          }
        } else if (!botIsBusy) {
          for (const ac of cappedArchiveCandidates) {
            let targetId = hub.bot.agentId;
            if (ac.projectName) {
              const routedId = await this.resolveProjectBotAgentIdFn(
                this.livePaseo,
                settings,
                ac.projectName,
                hub.bot.agentId,
              ).catch(() => null);
              if (routedId) targetId = routedId;
            }
            pushDelivery(targetId, { archiveCandidate: ac });
          }
        }
      }

      const deliveredDecisions: ParsedDecisionItem[] = [];
      const deliveredWorkers: FailedWorkerSignal[] = [];
      const deliveredArchives: ArchiveCandidateSignal[] = [];

      for (const [targetAgentId, bucket] of deliveries.entries()) {
        const prompt = buildProactiveHeartbeatPrompt({
          staleDecisions: bucket.staleDecisions,
          failedWorkers: bucket.failedWorkers,
          archiveCandidates: bucket.archiveCandidates,
          idleMinutes,
        });
        try {
          await this.sendWakePromptFn(this.livePaseo, settings, targetAgentId, prompt);
          deliveredDecisions.push(...bucket.staleDecisions);
          deliveredWorkers.push(...bucket.failedWorkers);
          deliveredArchives.push(...bucket.archiveCandidates);
        } catch {
          // Keep failed delivery un-marked so next heartbeat retries cleanly
        }
      }

      if (
        deliveredDecisions.length === 0 &&
        deliveredWorkers.length === 0 &&
        deliveredArchives.length === 0
      ) {
        if (stateMutated) {
          await this.saveState(state);
        }
        return { triggered: false, staleDecisions: [], failedWorkers: [], archiveCandidates: [] };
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
      for (const ac of deliveredArchives) {
        const prev = normalizeArchiveEvaluation(state.evaluatedArchives[ac.signature]);
        state.evaluatedArchives[ac.signature] = {
          lastEvaluatedAt: now,
          count: (prev?.count ?? 0) + 1,
        };
      }
      await this.saveState(state);

      const activeKinds = [
        deliveredDecisions.length > 0 ? "stale_decisions" : null,
        deliveredWorkers.length > 0 ? "failed_workers" : null,
        deliveredArchives.length > 0 ? "archive_review" : null,
      ].filter(Boolean) as Array<"stale_decisions" | "failed_workers" | "archive_review">;
      const reason = activeKinds.length > 1 ? "combined" : activeKinds[0];

      return {
        triggered: true,
        reason,
        staleDecisions: deliveredDecisions,
        failedWorkers: deliveredWorkers,
        archiveCandidates: deliveredArchives,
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
