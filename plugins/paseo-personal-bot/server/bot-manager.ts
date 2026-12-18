import crypto from "node:crypto";
import { access, mkdir, open, readdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TimelineEntryLike } from "../shared/activity-summary";
import {
  BOT_DISPATCHED_BY_LABEL,
  BOT_HANDOFF_ID_LABEL,
  BOT_RISK_LEVEL_LABEL,
  BOT_ROLE_COMMANDER,
  BOT_ROLE_HOUSEKEEPER,
  BOT_ROLE_LABEL,
  BOT_TASK_TITLE_LABEL,
  BOT_THREAD_KIND_LABEL,
  BOT_THREAD_PROJECT_LABEL,
  getDelegatedParentAgentId,
  hasPendingSubagentCallback,
  isDelegatedSubagent,
  normalizeProjectThreadKey,
  PERSONAL_BOT_CARD_KIND,
  type BotChatThread,
  type BotResolvedDecisionRule,
  type BotThreadKind,
  type DispatchCardData,
  type DispatchCardStatus,
  type HubHostItem,
  type HubProjectItem,
  type HubWorkerItem,
  type HubWorkspaceItem,
  type PendingDecisionItem,
  type PersonalBotSettings,
  type TaskRiskLevel,
  type ThreadContextUsage,
  type WorkerPermissionPolicy,
  type WorkspaceIsolationMode,
  type WorktreeAction,
} from "../shared/contracts";
import {
  INBOX_FEED_CONTEXT_END,
  INBOX_FEED_CONTEXT_START,
  parseSystemWakeBanner,
  stripInboxFeedContextBlock,
  stripLeadingRouteEchoLine,
} from "../shared/markdown-parser";
import { isStructuredQuestionPermission } from "../shared/question-form";
import { extractPendingDecisionsFromTimeline } from "../shared/sidebar-status";
import {
  buildReadOnlyToolPolicy,
  extractProviderId,
  pickReadOnlyModeId,
  pickWorkerModeId,
  shouldCreateWorktreeForDispatch,
} from "../shared/worker-mode";
import { findKnownHost, type MultiHostBridge } from "./host-bridge";
import { readResolvedDecisionRules } from "./memory-store";
import { resolveWorkerProfileRouting } from "./worker-profiles";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

export interface SingleHostCollected {
  running: number;
  attention: number;
  idle: number;
  stale: number;
  totalAgents: number;
  workspaces: HubWorkspaceItem[];
  dispatchedWorkers: HubWorkerItem[];
  projects: HubProjectItem[];
}

export function resolveBotDirectory(settings: PersonalBotSettings): string {
  const custom = settings.botDirectory.trim();
  if (custom) {
    return custom.startsWith("~")
      ? path.join(os.homedir(), custom.slice(1))
      : path.resolve(custom);
  }
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "personal-bot");
}

async function ensureDirectoryWithReadme(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const readmePath = path.join(dir, "README.md");
  try {
    await access(readmePath);
  } catch {
    await writeFile(
      readmePath,
      "# Personal Bot Home\n\nWorkspace home for Paseo Personal Bot multi-host orchestration state.\n",
      "utf8",
    );
  }
}

export function mapAgentStatusToCardStatus(agent: PaseoAgent): DispatchCardStatus {
  if (agent.archivedAt) return "archived";
  if (
    (agent.pendingPermissions?.length ?? 0) > 0 ||
    (agent.requiresAttention && agent.attentionReason === "permission")
  ) {
    return "needs_input";
  }
  const st = String(agent.status ?? "");
  if (st === "running" || st === "initializing" || st === "waiting") return "running";
  if (st === "error" || st === "failed") return "failed";
  return "idle";
}

export async function listAvailableProviders(
  paseo: PaseoApi,
): Promise<Array<{ id: string; label: string }>> {
  try {
    const snap = await paseo.providers.snapshot();
    const list = (snap.entries ?? [])
      .filter((p) => p.enabled !== false)
      .map((p) => ({
        id: p.provider,
        label: p.provider,
      }));
    if (list.length > 0) return list;
  } catch {
    // Fallback below
  }
  return [
    { id: "pi", label: "Pi" },
    { id: "claude", label: "Claude" },
    { id: "codex", label: "Codex" },
    { id: "opencode", label: "OpenCode" },
  ];
}

export async function resolvePreferredProvider(
  paseo: PaseoApi,
  configured: string,
): Promise<string> {
  const trimmed = configured.trim();
  if (trimmed) return trimmed;

  try {
    const recent = await paseo.agents.list({ scope: "active" });
    const sorted = [...recent.entries]
      .filter((e) => !e.agent.archivedAt && e.agent.provider)
      .sort((a, b) => Date.parse(b.agent.updatedAt) - Date.parse(a.agent.updatedAt));
    const latest = sorted[0]?.agent;
    if (latest) {
      return latest.model ? `${latest.provider}/${latest.model}` : latest.provider;
    }
  } catch {
    // Fallback
  }

  const providers = await listAvailableProviders(paseo);
  return providers[0]?.id ?? "claude";
}

const normalizeDir = (p: string | null | undefined) => (p ?? "").replace(/[\\/]+$/, "");

export function getCommanderThreadMeta(agent: {
  title?: string | null;
  labels?: Record<string, unknown> | null;
}): {
  threadKind: BotThreadKind;
  projectKey: string | null;
  projectName: string | null;
} {
  const labels = agent.labels && typeof agent.labels === "object" ? agent.labels : {};
  const rawProject =
    typeof labels[BOT_THREAD_PROJECT_LABEL] === "string"
      ? labels[BOT_THREAD_PROJECT_LABEL].trim()
      : "";
  const rawKind =
    typeof labels[BOT_THREAD_KIND_LABEL] === "string"
      ? labels[BOT_THREAD_KIND_LABEL].trim()
      : "";
  const projectKey = normalizeProjectThreadKey(rawProject);
  if (rawKind === "project" || projectKey) {
    return {
      threadKind: "project",
      projectKey,
      projectName: agent.title?.trim() || rawProject || projectKey,
    };
  }
  if (rawKind === "custom") {
    return {
      threadKind: "custom",
      projectKey: null,
      projectName: null,
    };
  }
  return {
    threadKind: "general",
    projectKey: null,
    projectName: null,
  };
}

export async function listCommanderAgents(paseo: PaseoApi): Promise<PaseoAgent[]> {
  const list = await paseo.agents.list({
    scope: "active",
    includeBackground: true,
    filter: { includeBackground: true },
  });
  return list.entries
    .map((entry) => entry.agent)
    .filter(
      (agent) =>
        !agent.archivedAt &&
        agent.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER,
    )
    .sort((a, b) => {
      const ma = getCommanderThreadMeta(a);
      const mb = getCommanderThreadMeta(b);
      const aGen = ma.threadKind === "general" ? 0 : 1;
      const bGen = mb.threadKind === "general" ? 0 : 1;
      if (aGen !== bGen) return aGen - bGen;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
}

export async function findGeneralCommanderAgent(paseo: PaseoApi): Promise<PaseoAgent | null> {
  const commanders = await listCommanderAgents(paseo);
  return (
    commanders.find((a) => getCommanderThreadMeta(a).threadKind === "general") ??
    commanders[0] ??
    null
  );
}

export async function findCommanderAgent(paseo: PaseoApi): Promise<PaseoAgent | null> {
  return findGeneralCommanderAgent(paseo);
}

/**
 * Resolves a Vesper commander thread by agentId, project name/key (with or without
 * leading `#`/`@`), topic title, or Inbox alias ("inbox" / "general" / "收件箱" / "总控").
 */
export async function resolveCommanderThreadByQuery(
  paseo: PaseoApi,
  threadQuery: string,
  preloadedCommanders?: readonly PaseoAgent[],
): Promise<PaseoAgent | null> {
  const rawQuery = threadQuery.trim();
  if (!rawQuery) return null;
  const commanders = preloadedCommanders ?? (await listCommanderAgents(paseo));
  const stripped = rawQuery.replace(/^[#@＠\s]+/, "").trim();
  const lower = stripped.toLowerCase();
  const normKey = normalizeProjectThreadKey(stripped);

  const isGeneralAlias =
    lower === "inbox" ||
    lower === "general" ||
    lower === "收件箱" ||
    lower === "总控";

  return (
    commanders.find((a) => a.id === rawQuery || a.id === stripped) ??
    (isGeneralAlias
      ? commanders.find((a) => getCommanderThreadMeta(a).threadKind === "general")
      : undefined) ??
    (normKey
      ? commanders.find((a) => getCommanderThreadMeta(a).projectKey === normKey)
      : undefined) ??
    commanders.find((a) => {
      const meta = getCommanderThreadMeta(a);
      return (
        (meta.projectName ?? "").trim().toLowerCase() === lower ||
        (a.title ?? "").trim().toLowerCase() === lower
      );
    }) ??
    commanders.find((a) => {
      const meta = getCommanderThreadMeta(a);
      const pName = (meta.projectName ?? "").trim().toLowerCase();
      const title = (a.title ?? "").trim().toLowerCase();
      return (pName && pName.includes(lower)) || (title && title.includes(lower));
    }) ??
    null
  );
}

/**
 * Reads recent user/assistant conversation messages from another Vesper thread
 * (matched by agentId, project name/key, title, or "inbox"/"general") so Inbox
 * or any project thread can pull exact context across isolated topic threads
 * on demand during cross-project coordination.
 */
export async function readCommanderThreadMessages(
  paseo: PaseoApi,
  input: {
    threadQuery: string;
    messageLimit?: number;
    maxChars?: number;
  },
): Promise<
  | {
      ok: true;
      thread: {
        agentId: string;
        title: string;
        threadKind: BotThreadKind;
        projectKey: string | null;
        projectName: string | null;
        status: string;
        updatedAt: string;
      };
      messages: Array<{
        role: "user" | "assistant";
        text: string;
        totalChars: number;
        truncated: boolean;
      }>;
    }
  | {
      ok: false;
      error: string;
      availableThreads: Array<{
        agentId: string;
        title: string;
        threadKind: BotThreadKind;
        projectName: string | null;
      }>;
    }
> {
  const commanders = await listCommanderAgents(paseo);
  const matched = await resolveCommanderThreadByQuery(paseo, input.threadQuery, commanders);

  if (!matched) {
    return {
      ok: false,
      error: `Thread "${input.threadQuery}" not found.`,
      availableThreads: commanders.map((a) => {
        const meta = getCommanderThreadMeta(a);
        return {
          agentId: a.id,
          title: a.title || meta.projectName || "Thread",
          threadKind: meta.threadKind,
          projectName: meta.projectName,
        };
      }),
    };
  }

  const msgLimit =
    typeof input.messageLimit === "number" && Number.isFinite(input.messageLimit)
      ? Math.max(2, Math.min(30, Math.floor(input.messageLimit)))
      : 10;
  const perMsgMax =
    typeof input.maxChars === "number" && Number.isFinite(input.maxChars)
      ? Math.max(400, Math.min(24_000, Math.floor(input.maxChars)))
      : 6_000;

  const fetchLimit = Math.min(90, msgLimit * 4);
  const tail = await paseo.agents
    .ref(matched.id)
    .timeline.refetch({ direction: "tail", limit: fetchLimit })
    .catch(() => null);

  const rawEntries = (tail?.entries ?? []) as Array<{
    item: { type: string; text?: unknown };
  }>;
  const chatEntries = rawEntries
    .map((e) => {
      if (e.item.type === "user_message" && typeof e.item.text === "string") {
        return { item: { ...e.item, text: stripInboxFeedContextBlock(e.item.text) } };
      }
      return e;
    })
    .filter(
      (e) =>
        (e.item.type === "assistant_message" || e.item.type === "user_message") &&
        typeof e.item.text === "string" &&
        e.item.text.trim().length > 0,
    )
    .slice(-msgLimit);

  const formatted = formatInspectMessages(chatEntries, { maxChars: perMsgMax }).map((m) => ({
    role: (m.type === "assistant_message" ? "assistant" : "user") as "user" | "assistant",
    text: m.text,
    totalChars: m.totalChars,
    truncated: m.truncated,
  }));

  const meta = getCommanderThreadMeta(matched);
  return {
    ok: true,
    thread: {
      agentId: matched.id,
      title: matched.title || meta.projectName || "Thread",
      threadKind: meta.threadKind,
      projectKey: meta.projectKey,
      projectName: meta.projectName,
      status: matched.status,
      updatedAt: matched.updatedAt,
    },
    messages: formatted,
  };
}

export interface UnifiedInboxFeedSnippet {
  threadId: string;
  title: string;
  queryKey: string;
  updatedAtMs: number;
  excerpt: string;
}

function formatCompactAgeEn(ageMs: number): string {
  const sec = Math.max(0, Math.floor(ageMs / 1000));
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

/**
 * Formats recent sibling `#project` / topic thread replies into a bounded, machine-delimited
 * context block prepended to user messages sent directly to the General (Inbox) thread.
 *
 * Lives strictly at the conversation tail (never the System Prompt) so prompt-cache prefixes
 * stay 100% byte-stable, and is stripped by `stripInboxFeedContextBlock` in the client UI.
 */
export function formatUnifiedInboxFeedContext(
  items: readonly UnifiedInboxFeedSnippet[],
  nowMs = Date.now(),
): string | null {
  if (items.length === 0) return null;
  const sorted = [...items]
    .filter((item) => item.excerpt.trim().length > 0)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, 4);
  if (sorted.length === 0) return null;

  const lines: string[] = [
    INBOX_FEED_CONTEXT_START,
    "[Unified Inbox Recent Thread Feed — Context Only]",
    "The user replied directly in Unified Inbox (which interleaves messages from all threads chronologically). Latest sibling thread updates visible right above the user's message:",
  ];

  let budget = 1_150;
  for (let i = 0; i < sorted.length && budget > 40; i++) {
    const item = sorted[i]!;
    const maxExcerpt = Math.min(i === 0 ? 340 : 180, budget);
    const flat = stripLeadingRouteEchoLine(item.excerpt)
      .replace(/\s+/g, " ")
      .trim();
    if (!flat) continue;
    const clipped =
      flat.length > maxExcerpt ? `${flat.slice(0, Math.max(20, maxExcerpt - 1))}…` : flat;
    budget -= clipped.length;
    const age = formatCompactAgeEn(nowMs - item.updatedAtMs);
    lines.push(`${i + 1}. #${item.title} (${age} · thread="${item.queryKey}"): ${clipped}`);
  }

  if (lines.length <= 3) return null;
  lines.push(
    "Routing & Context Rule: If the user's message below refers to any recent update above (especially #1, e.g. via pronouns like \"这个/那个/刚才/这版/按这个办/this/that\"), call `personal_bot_thread_read({ thread: \"<queryKey>\" })` FIRST to inspect the full reply before answering or dispatching, and route any worker dispatch + `personal_bot_mark_decisions_read({ thread: \"<queryKey>\" })` to THAT project — NEVER guess an older project from stale Inbox history.",
    INBOX_FEED_CONTEXT_END,
  );
  return lines.join("\n");
}

const INBOX_FEED_CONTEXT_MAX_AGE_MS = 6 * 3_600_000;

/**
 * Collects the latest visible assistant replies from up to 4 recently active sibling
 * `#project` / topic threads (within 6h) so the General (Inbox) commander never misroutes
 * an unqualified follow-up typed in Unified Inbox.
 */
export async function buildUnifiedInboxFeedContext(
  paseo: PaseoApi,
  generalAgentId: string,
  nowMs = Date.now(),
): Promise<string | null> {
  const commanders = await listCommanderAgents(paseo).catch(() => [] as PaseoAgent[]);
  const siblings = commanders
    .filter((a) => {
      if (a.id === generalAgentId || a.archivedAt) return false;
      const meta = getCommanderThreadMeta(a);
      if (meta.threadKind === "general") return false;
      const ts = Date.parse(a.updatedAt);
      return Number.isFinite(ts) && nowMs - ts <= INBOX_FEED_CONTEXT_MAX_AGE_MS;
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 4);

  if (siblings.length === 0) return null;

  const snippets = await Promise.all(
    siblings.map(async (agent): Promise<UnifiedInboxFeedSnippet | null> => {
      const tail = await paseo.agents
        .ref(agent.id)
        .timeline.refetch({ direction: "tail", projection: "projected", limit: 10 })
        .catch(() => null);
      const entries = (tail?.entries ?? []) as Array<{
        timestamp?: string;
        item: { type: string; text?: unknown };
      }>;
      let latestText = "";
      let latestTs = Date.parse(agent.updatedAt) || nowMs;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]!;
        if (
          entry.item.type !== "assistant_message" ||
          typeof entry.item.text !== "string" ||
          !entry.item.text.trim()
        ) {
          continue;
        }
        // Skip silent background archive-sweep turns so they never pollute Inbox context
        let isArchiveSweepReply = false;
        for (let j = i - 1; j >= 0; j--) {
          const prev = entries[j]!;
          if (prev.item.type === "user_message" && typeof prev.item.text === "string") {
            const wake = parseSystemWakeBanner(stripInboxFeedContextBlock(prev.item.text));
            if (wake?.isArchiveSweep) isArchiveSweepReply = true;
            break;
          }
          if (prev.item.type === "assistant_message") break;
        }
        if (isArchiveSweepReply) continue;
        latestText = entry.item.text.trim();
        if (entry.timestamp) {
          const parsed = Date.parse(entry.timestamp);
          if (Number.isFinite(parsed)) latestTs = parsed;
        }
        break;
      }
      if (!latestText) return null;
      const meta = getCommanderThreadMeta(agent);
      const title = agent.title || meta.projectName || "Thread";
      const queryKey = meta.projectName || meta.projectKey || title;
      return {
        threadId: agent.id,
        title,
        queryKey,
        updatedAtMs: latestTs,
        excerpt: latestText,
      };
    }),
  );

  return formatUnifiedInboxFeedContext(
    snippets.filter((s): s is UnifiedInboxFeedSnippet => s !== null),
    nowMs,
  );
}

/**
 * Creates or reuses a hidden background workspace (modeled after oliexe/paseo-bots)
 * so Personal Bot never clutters the user's sidebar workspace list.
 */
async function ensureBotBackgroundWorkspace(
  paseo: PaseoApi,
  settings: PersonalBotSettings,
) {
  const botDir = resolveBotDirectory(settings);
  await ensureDirectoryWithReadme(botDir);
  const targetNorm = normalizeDir(botDir);
  const title = settings.botName || "Vesper";

  const { entries } = await paseo.workspaces.list({
    includeBackground: true,
    filter: { includeBackground: true },
  });
  const existingBg = entries.find(
    (ws) =>
      ws.background === true &&
      normalizeDir(ws.workspaceDirectory ?? ws.projectRootPath) === targetNorm,
  );
  if (existingBg) {
    const handle = paseo.workspaces.ref(existingBg);
    if (existingBg.title !== title) {
      await handle.setTitle(title).catch(() => undefined);
    }
    return handle;
  }

  return paseo.workspaces.create({
    title,
    background: true,
    source: { kind: "directory", path: botDir },
  });
}

const HANDOFF_TTL_MS = 30 * 60 * 1000;
const pendingHandoffs = new Map<string, { text: string; createdAt: number }>();

function prunePendingHandoffs(): void {
  const now = Date.now();
  for (const [id, item] of pendingHandoffs.entries()) {
    if (now - item.createdAt > HANDOFF_TTL_MS) {
      pendingHandoffs.delete(id);
    }
  }
  while (pendingHandoffs.size > 10) {
    const oldest = pendingHandoffs.keys().next().value;
    if (!oldest) break;
    pendingHandoffs.delete(oldest);
  }
}

export function getPendingHandoff(handoffId: string): string | undefined {
  prunePendingHandoffs();
  return pendingHandoffs.get(handoffId)?.text;
}

async function extractHandoffContext(
  paseo: PaseoApi,
  agentId: string,
): Promise<string | undefined> {
  try {
    const tail = await paseo.agents
      .ref(agentId)
      .timeline.refetch({ direction: "tail", projection: "projected", limit: 12 });
    const turns = (tail.entries ?? [])
      .filter(
        (e) =>
          (e.item.type === "user_message" || e.item.type === "assistant_message") &&
          "text" in e.item &&
          typeof e.item.text === "string" &&
          e.item.text.trim().length > 0,
      )
      .slice(-6);
    if (turns.length === 0) return undefined;

    let remaining = 2_400;
    const lines: string[] = [];
    for (const entry of turns) {
      if (remaining <= 0) break;
      const role = entry.item.type === "user_message" ? "User" : "Assistant";
      const raw = (
        "text" in entry.item && typeof entry.item.text === "string"
          ? entry.item.type === "user_message"
            ? stripInboxFeedContextBlock(entry.item.text)
            : entry.item.text
          : ""
      )
        .replace(/\s+/g, " ")
        .trim();
      const snippet = raw.slice(0, Math.min(500, remaining));
      remaining -= snippet.length;
      lines.push(`- ${role}: ${snippet}${raw.length > snippet.length ? "…" : ""}`);
    }
    return lines.length > 0 ? lines.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

export async function createCommanderChat(
  paseo: PaseoApi,
  settings: PersonalBotSettings,
  options?: {
    title?: string;
    provider?: string;
    thinkingOptionId?: string;
    replaceEmptyAgentId?: string;
    carryContext?: boolean;
    mode?: "reset" | "thread";
    threadKind?: BotThreadKind;
    projectName?: string;
  },
): Promise<{
  workspaceId: string;
  agentId: string;
  title: string;
  threadKind: BotThreadKind;
  projectKey: string | null;
}> {
  const existingCommanders = await listCommanderAgents(paseo).catch(() => [] as PaseoAgent[]);
  const mode = options?.mode ?? "reset";
  const targetExisting = options?.replaceEmptyAgentId
    ? existingCommanders.find((a) => a.id === options.replaceEmptyAgentId) ?? null
    : existingCommanders.find((a) => getCommanderThreadMeta(a).threadKind === "general") ??
      existingCommanders[0] ??
      null;
  const sourceAgentId = options?.replaceEmptyAgentId || targetExisting?.id;
  const inheritedMeta =
    mode === "reset" && targetExisting ? getCommanderThreadMeta(targetExisting) : null;

  const projectKey = normalizeProjectThreadKey(
    options?.projectName ?? inheritedMeta?.projectKey ?? null,
  );
  const threadKind: BotThreadKind =
    options?.threadKind ??
    (projectKey ? "project" : inheritedMeta?.threadKind ?? (mode === "thread" ? "custom" : "general"));

  let handoffId: string | undefined;
  if (options?.carryContext && sourceAgentId) {
    const handoffText = await extractHandoffContext(paseo, sourceAgentId);
    if (handoffText) {
      prunePendingHandoffs();
      handoffId = crypto.randomUUID();
      pendingHandoffs.set(handoffId, { text: handoffText, createdAt: Date.now() });
    }
  }

  // Only archive prior thread(s) when explicitly resetting a thread; sibling project/custom
  // threads stay intact!
  if (mode === "reset") {
    const idsToArchive = new Set<string>();
    if (options?.replaceEmptyAgentId) {
      idsToArchive.add(options.replaceEmptyAgentId);
    } else if (threadKind === "general") {
      for (const a of existingCommanders) {
        if (getCommanderThreadMeta(a).threadKind === "general") {
          idsToArchive.add(a.id);
        }
      }
    }
    if (idsToArchive.size > 0) {
      await Promise.all(
        [...idsToArchive].map((id) =>
          paseo.agents
            .ref(id)
            .archive()
            .catch(() => undefined),
        ),
      );
    }
  }

  const workspace = await ensureBotBackgroundWorkspace(paseo, settings);
  // Inherit active General thread's live provider/thinking when creating a new project thread
  // without explicit overrides so all threads stay consistent with the user's chosen model.
  const referenceAgent =
    existingCommanders.find((a) => getCommanderThreadMeta(a).threadKind === "general") ??
    existingCommanders[0] ??
    null;
  const inheritedProvider = referenceAgent?.provider
    ? referenceAgent.model
      ? `${referenceAgent.provider}/${referenceAgent.model}`
      : referenceAgent.provider
    : "";
  const provider = await resolvePreferredProvider(
    paseo,
    options?.provider?.trim() || inheritedProvider || settings.provider,
  );
  const thinkingOptionId =
    options?.thinkingOptionId?.trim() ||
    referenceAgent?.thinkingOptionId?.trim() ||
    settings.thinkingOptionId?.trim() ||
    undefined;

  const resolvedTitle =
    options?.title?.trim() ||
    (threadKind === "project"
      ? options?.projectName?.trim() || inheritedMeta?.projectName || projectKey || "Project"
      : threadKind === "general"
        ? settings.botName || "Vesper"
        : "New Thread");

  const agent = await workspace.agents.create({
    config: {
      provider,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    },
    title: resolvedTitle,
    labels: {
      [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
      [BOT_THREAD_KIND_LABEL]: threadKind,
      ...(projectKey ? { [BOT_THREAD_PROJECT_LABEL]: projectKey } : {}),
      ...(handoffId ? { [BOT_HANDOFF_ID_LABEL]: handoffId } : {}),
    },
  });
  return {
    workspaceId: workspace.id,
    agentId: agent.id,
    title: resolvedTitle,
    threadKind,
    projectKey,
  };
}

const inFlightProjectThreads = new Map<
  string,
  Promise<{
    workspaceId: string;
    agentId: string;
    title: string;
    projectKey: string;
    created: boolean;
  } | null>
>();

let inFlightHousekeeperPromise: Promise<{ workspaceId: string; agentId: string }> | null = null;

/**
 * Ensures a dedicated silent background Housekeeper agent exists inside Vesper's hidden
 * workspace so delayed autonomous archive sweeps NEVER pollute user Threads / Inbox or
 * consume precious context window in active `#project` threads.
 * Automatically rotates the housekeeper session once its context exceeds 65% while idle.
 */
export async function ensureHousekeeperAgent(
  paseo: PaseoApi,
  settings: PersonalBotSettings,
): Promise<{ workspaceId: string; agentId: string }> {
  if (inFlightHousekeeperPromise) return inFlightHousekeeperPromise;
  const task = (async (): Promise<{ workspaceId: string; agentId: string }> => {
    const bot = await ensureCommanderBot(paseo, settings);
    const workspace = paseo.workspaces.ref(bot.workspaceId);
    const { entries } = await paseo.agents.list({
      scope: "active",
      includeBackground: true,
    } as Parameters<typeof paseo.agents.list>[0]);
    const existing = entries
      .map((e) => e.agent)
      .filter(
        (a) =>
          !a.archivedAt &&
          a.workspaceId === bot.workspaceId &&
          a.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_HOUSEKEEPER,
      )
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

    const current = existing[0];
    if (current) {
      const status = String(current.status ?? "");
      const isBusy =
        status === "running" || status === "initializing" || status === "waiting";
      const used = current.lastUsage?.contextWindowUsedTokens;
      const max = current.lastUsage?.contextWindowMaxTokens;
      const shouldRotate =
        !isBusy &&
        typeof used === "number" &&
        typeof max === "number" &&
        max > 0 &&
        used / max >= 0.65;
      if (!shouldRotate) {
        return { workspaceId: bot.workspaceId, agentId: current.id };
      }
      await paseo.agents.ref(current.id).archive().catch(() => undefined);
    }

    const commanders = await listCommanderAgents(paseo).catch(() => []);
    const refCommander = commanders[0];
    const refProviderSpec = refCommander
      ? refCommander.model
        ? `${refCommander.provider}/${refCommander.model}`
        : refCommander.provider
      : undefined;
    const provider = await resolvePreferredProvider(
      paseo,
      refProviderSpec || settings.provider || "",
    );
    const created = await workspace.agents.create({
      config: {
        provider,
        ...(settings.thinkingOptionId?.trim()
          ? { thinkingOptionId: settings.thinkingOptionId.trim() }
          : {}),
      },
      title: "Vesper Housekeeper",
      labels: {
        [BOT_ROLE_LABEL]: BOT_ROLE_HOUSEKEEPER,
      },
    });
    return { workspaceId: bot.workspaceId, agentId: created.id };
  })();

  inFlightHousekeeperPromise = task;
  try {
    return await task;
  } finally {
    if (inFlightHousekeeperPromise === task) {
      inFlightHousekeeperPromise = null;
    }
  }
}

/**
 * Finds or auto-creates a dedicated Vesper thread for a given project name
 * (e.g. `hot_graphv3`, `anime_director`). Never archives existing sibling threads,
 * and serializes concurrent creation per projectKey so parallel dispatches never
 * spawn duplicate threads.
 */
export async function ensureProjectThread(
  paseo: PaseoApi,
  settings: PersonalBotSettings,
  projectName: string,
): Promise<{
  workspaceId: string;
  agentId: string;
  title: string;
  projectKey: string;
  created: boolean;
} | null> {
  const projectKey = normalizeProjectThreadKey(projectName);
  if (!projectKey) return null;

  const existingInFlight = inFlightProjectThreads.get(projectKey);
  if (existingInFlight) {
    const awaited = await existingInFlight;
    return awaited ? { ...awaited, created: false } : null;
  }

  const run = (async () => {
    const commanders = await listCommanderAgents(paseo);
    const existing = commanders.find((a) => {
      if (!a.workspaceId) return false;
      const meta = getCommanderThreadMeta(a);
      if (meta.projectKey === projectKey) return true;
      // Defensive match: if the user manually created a non-general thread with the
      // exact same normalized title before the repo/workspace existed, reuse it instead
      // of spawning a duplicate thread!
      if (
        meta.threadKind !== "general" &&
        normalizeProjectThreadKey(a.title) === projectKey
      ) {
        return true;
      }
      return false;
    });
    if (existing && existing.workspaceId) {
      return {
        workspaceId: existing.workspaceId,
        agentId: existing.id,
        title: existing.title || projectName.trim() || projectKey,
        projectKey,
        created: false,
      };
    }

    const displayTitle = projectName.trim().replace(/^#+\s*/, "") || projectKey;
    const created = await createCommanderChat(paseo, settings, {
      mode: "thread",
      threadKind: "project",
      projectName: displayTitle,
      title: displayTitle,
    });
    return {
      workspaceId: created.workspaceId,
      agentId: created.agentId,
      title: created.title,
      projectKey,
      created: true,
    };
  })();

  inFlightProjectThreads.set(projectKey, run);
  try {
    return await run;
  } finally {
    if (inFlightProjectThreads.get(projectKey) === run) {
      inFlightProjectThreads.delete(projectKey);
    }
  }
}

/**
 * Routes a worker/report to its dedicated project thread when a canonical project name is
 * known; otherwise falls back cleanly to the caller thread or General commander thread.
 */
export async function resolveCommanderThreadForProject(
  paseo: PaseoApi,
  settings: PersonalBotSettings,
  projectName: string | null | undefined,
  fallbackBotAgentId?: string | null,
): Promise<{
  agentId: string;
  workspaceId?: string;
  title: string;
  projectKey: string | null;
  created: boolean;
} | null> {
  if (projectName) {
    const proj = await ensureProjectThread(paseo, settings, projectName).catch(() => null);
    if (proj) return proj;
  }
  if (fallbackBotAgentId) {
    const snap = await paseo.agents.ref(fallbackBotAgentId).refresh().catch(() => null);
    if (snap?.agent && !snap.agent.archivedAt) {
      const meta = getCommanderThreadMeta(snap.agent);
      return {
        agentId: snap.agent.id,
        workspaceId: snap.agent.workspaceId ?? undefined,
        title: snap.agent.title || settings.botName || "Vesper",
        projectKey: meta.projectKey,
        created: false,
      };
    }
  }
  const general = await ensureCommanderBot(paseo, settings).catch(() => null);
  if (!general) return null;
  return {
    agentId: general.agentId,
    workspaceId: general.workspaceId,
    title: settings.botName || "Vesper",
    projectKey: null,
    created: general.created,
  };
}

export async function ensureCommanderBot(
  paseo: PaseoApi,
  settings: PersonalBotSettings,
): Promise<{ workspaceId: string; agentId: string; created: boolean }> {
  const existing = await findGeneralCommanderAgent(paseo);
  if (existing && existing.workspaceId) {
    return {
      workspaceId: existing.workspaceId,
      agentId: existing.id,
      created: false,
    };
  }

  const created = await createCommanderChat(paseo, settings, {
    mode: "thread",
    threadKind: "general",
  });
  return {
    workspaceId: created.workspaceId,
    agentId: created.agentId,
    created: true,
  };
}

export async function archiveCommanderChat(
  paseo: PaseoApi,
  settings: PersonalBotSettings,
  agentId: string,
): Promise<{ nextAgentId: string; createdFresh: boolean }> {
  await paseo.agents.ref(agentId).archive();
  const remaining = (await listCommanderAgents(paseo)).filter((a) => a.id !== agentId);
  if (remaining[0]) {
    return { nextAgentId: remaining[0].id, createdFresh: false };
  }
  const fresh = await createCommanderChat(paseo, settings);
  return { nextAgentId: fresh.agentId, createdFresh: true };
}

export async function appendDispatchCard(
  paseo: PaseoApi,
  botAgentId: string,
  card: DispatchCardData,
): Promise<void> {
  try {
    let targetBotId = botAgentId;
    const snap = await paseo.agents.ref(targetBotId).refresh().catch(() => null);
    if (!snap?.agent || snap.agent.archivedAt) {
      const fallback = await findCommanderAgent(paseo);
      if (!fallback) return;
      targetBotId = fallback.id;
    }
    await paseo.agents.ref(targetBotId).timeline.append({
      type: "plugin",
      id: `pb-card-${crypto.randomUUID()}`,
      kind: PERSONAL_BOT_CARD_KIND,
      version: 1,
      data: card,
    });
  } catch {
    // Ignore if unavailable
  }
}

export async function collectSingleHostState(
  api: PaseoApi,
  host: { serverId: string; label: string },
  staleWorkspaceHours: number,
  excludeAgentId?: string | null,
  excludeWorkspaceId?: string | null,
): Promise<SingleHostCollected> {
  const [wsResult, agentResult, projectResult] = await Promise.all([
    api.workspaces.list(),
    api.agents.list({ scope: "active", includeBackground: true } as Parameters<
      typeof api.agents.list
    >[0]),
    api.projects.list().catch(() => ({ projects: [] })),
  ]);

  const nowMs = Date.now();
  const activeChildrenByParent = new Map<string, number>();
  const latestChildUpdatedAtByParent = new Map<string, string>();
  for (const entry of agentResult.entries) {
    const a = entry.agent;
    if (a.archivedAt) continue;
    const parentId = getDelegatedParentAgentId(a);
    if (!parentId) continue;
    if (a.updatedAt) {
      const prev = latestChildUpdatedAtByParent.get(parentId);
      if (!prev || Date.parse(a.updatedAt) > Date.parse(prev)) {
        latestChildUpdatedAtByParent.set(parentId, a.updatedAt);
      }
    }
    const childBusy =
      a.status === "running" ||
      a.status === "initializing" ||
      (a.pendingPermissions?.length ?? 0) > 0;
    if (childBusy) {
      activeChildrenByParent.set(parentId, (activeChildrenByParent.get(parentId) ?? 0) + 1);
    }
  }

  const activeAgents = agentResult.entries
    .map((e) => e.agent)
    .filter(
      (a) =>
        !a.archivedAt &&
        !a.background &&
        a.labels?.[BOT_ROLE_LABEL] !== BOT_ROLE_COMMANDER &&
        a.labels?.[BOT_ROLE_LABEL] !== BOT_ROLE_HOUSEKEEPER &&
        !isDelegatedSubagent(a),
    );

  const isAgentEffectivelyRunning = (a: PaseoAgent): boolean =>
    a.status === "running" ||
    a.status === "initializing" ||
    (a.status !== "error" &&
      ((activeChildrenByParent.get(a.id) ?? 0) > 0 ||
        (a.backgroundWork?.count ?? 0) > 0 ||
        hasPendingSubagentCallback(a.updatedAt, latestChildUpdatedAtByParent.get(a.id), nowMs)));

  const effectiveStatus = (a: PaseoAgent): DispatchCardStatus => {
    const base = mapAgentStatusToCardStatus(a);
    if (base === "needs_input" || base === "failed" || base === "archived") return base;
    return isAgentEffectivelyRunning(a) ? "running" : base;
  };

  const wsNameById = new Map<string, string>();
  const wsProjectById = new Map<string, string>();
  for (const ws of wsResult.entries) {
    wsNameById.set(
      ws.id,
      ws.title || ws.projectDisplayName || path.basename(ws.workspaceDirectory),
    );
    if (ws.projectDisplayName) {
      wsProjectById.set(ws.id, ws.projectDisplayName);
    }
  }

  const agentsByWorkspace = new Map<string, PaseoAgent[]>();
  let running = 0;
  let attention = 0;
  let idle = 0;
  let totalAgents = 0;

  for (const agent of activeAgents) {
    if (excludeAgentId && agent.id === excludeAgentId) continue;
    if (agent.workspaceId) {
      const list = agentsByWorkspace.get(agent.workspaceId) ?? [];
      list.push(agent);
      agentsByWorkspace.set(agent.workspaceId, list);
    }
    totalAgents++;
    if (isAgentEffectivelyRunning(agent)) {
      running++;
    } else if (agent.requiresAttention) {
      attention++;
    } else {
      idle++;
    }
  }

  const staleThresholdMs = Math.max(1, staleWorkspaceHours) * 3_600_000;
  let stale = 0;

  const workspaces: HubWorkspaceItem[] = wsResult.entries
    .filter((ws) => !excludeWorkspaceId || ws.id !== excludeWorkspaceId)
    .map((ws) => {
      const wsAgents = (agentsByWorkspace.get(ws.id) ?? []).sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      );
      const runningCount = wsAgents.filter((a) => isAgentEffectivelyRunning(a)).length;
      const attentionCount = wsAgents.filter((a) => Boolean(a.requiresAttention)).length;
      const lastActivityAt = wsAgents[0]?.updatedAt ?? null;
      const ageMs = lastActivityAt ? nowMs - Date.parse(lastActivityAt) : staleThresholdMs + 1;
      const isStale = runningCount === 0 && attentionCount === 0 && ageMs >= staleThresholdMs;
      if (isStale) stale++;

      return {
        hostId: host.serverId,
        hostLabel: host.label,
        id: ws.id,
        projectId: ws.projectId,
        projectName: ws.projectDisplayName,
        title: ws.title || ws.projectDisplayName || path.basename(ws.workspaceDirectory),
        directory: ws.workspaceDirectory,
        status: ws.status,
        agentCount: wsAgents.length,
        runningCount,
        attentionCount,
        primaryAgentId: wsAgents[0]?.id ?? null,
        lastActivityAt,
        isStale,
        agents: wsAgents.map((a) => {
          const isRunning = isAgentEffectivelyRunning(a);
          const aAgeMs = a.updatedAt ? nowMs - Date.parse(a.updatedAt) : staleThresholdMs + 1;
          return {
            agentId: a.id,
            title: a.labels?.[BOT_TASK_TITLE_LABEL] || a.title || `Agent ${a.id.slice(0, 7)}`,
            provider: a.model ? `${a.provider}/${a.model}` : a.provider,
            status: effectiveStatus(a),
            updatedAt: a.updatedAt,
            lastUserMessageAt:
              (a as { lastUserMessageAt?: string | null }).lastUserMessageAt ?? null,
            isDispatched: Boolean(a.labels?.[BOT_DISPATCHED_BY_LABEL]),
            isStale: !isRunning && !a.requiresAttention && aAgeMs >= staleThresholdMs,
          };
        }),
      };
    });

  const dispatchedWorkers: HubWorkerItem[] = activeAgents
    .filter((a) => Boolean(a.labels?.[BOT_DISPATCHED_BY_LABEL]) && Boolean(a.workspaceId))
    .map((a) => ({
      hostId: host.serverId,
      hostLabel: host.label,
      agentId: a.id,
      workspaceId: a.workspaceId!,
      workspaceName: wsNameById.get(a.workspaceId!) ?? path.basename(a.cwd),
      projectName: wsProjectById.get(a.workspaceId!) ?? null,
      botAgentId: a.labels?.[BOT_DISPATCHED_BY_LABEL] ?? null,
      taskTitle: a.labels?.[BOT_TASK_TITLE_LABEL] || a.title || `Task ${a.id.slice(0, 7)}`,
      provider: a.model ? `${a.provider}/${a.model}` : a.provider,
      status: effectiveStatus(a),
      updatedAt: a.updatedAt,
      lastUserMessageAt:
        (a as { lastUserMessageAt?: string | null }).lastUserMessageAt ?? null,
    }));

  const projects: HubProjectItem[] = (projectResult.projects ?? []).map((p) => ({
    hostId: host.serverId,
    hostLabel: host.label,
    id: p.projectId,
    displayName: p.projectDisplayName,
    rootPath: p.projectRootPath,
  }));

  return {
    running,
    attention,
    idle,
    stale,
    totalAgents,
    workspaces,
    dispatchedWorkers,
    projects,
  };
}

async function collectFromTargetHost(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  host: HubHostItem,
  staleWorkspaceHours: number,
  excludeAgentId?: string | null,
  excludeWorkspaceId?: string | null,
): Promise<SingleHostCollected | null> {
  if (host.status !== "online") return null;

  try {
    if (host.transport === "self") {
      return await collectSingleHostState(
        paseo,
        host,
        staleWorkspaceHours,
        excludeAgentId,
        excludeWorkspaceId,
      );
    }
    if (host.transport === "daemon") {
      const remoteApi = await paseo.hosts.client(host.serverId);
      return await collectSingleHostState(remoteApi, host, staleWorkspaceHours);
    }
    return await bridge.callClientBridge<SingleHostCollected>(
      host.serverId,
      "collect-host",
      {
        hostLabel: host.label,
        staleWorkspaceHours,
      },
    );
  } catch {
    return null;
  }
}

const PI_TAIL_READ_BYTES = 96 * 1024;
const piHeaderIdCache = new Map<string, { mtimeMs: number; sessionId: string | null }>();
const piTailUsageCache = new Map<
  string,
  {
    mtimeMs: number;
    size: number;
    usage: {
      usedTokens: number;
      inputTokens?: number;
      cachedInputTokens?: number;
      outputTokens?: number;
    } | null;
  }
>();

function encodePiSessionDirName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

async function readPiSessionHeaderId(filePath: string, mtimeMs: number): Promise<string | null> {
  const cached = piHeaderIdCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.sessionId;
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const firstLine = buf.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0] ?? "";
    const parsed = JSON.parse(firstLine) as { type?: string; id?: string };
    const sessionId =
      parsed.type === "session" && typeof parsed.id === "string" && parsed.id.trim()
        ? parsed.id.trim()
        : null;
    piHeaderIdCache.set(filePath, { mtimeMs, sessionId });
    return sessionId;
  } catch {
    piHeaderIdCache.set(filePath, { mtimeMs, sessionId: null });
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

async function findPiSessionFileForId(
  cwd: string,
  sessionId: string,
  piSessionsRoot?: string,
): Promise<{ filePath: string; mtimeMs: number; size: number } | null> {
  if (!cwd || !sessionId) return null;
  const root = piSessionsRoot ?? path.join(os.homedir(), ".pi", "agent", "sessions");
  const dir = path.join(root, encodePiSessionDirName(cwd));
  let entries: string[];
  try {
    entries = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return null;
  }
  const suffix = `_${sessionId}.jsonl`;
  const directMatch = entries.find((name) => name.endsWith(suffix));
  if (directMatch) {
    const filePath = path.join(dir, directMatch);
    const st = await stat(filePath).catch(() => null);
    if (st) return { filePath, mtimeMs: st.mtimeMs, size: st.size };
  }
  // Fallback for migrated/grafted sessions whose internal header `id` differs from filename
  for (const name of entries) {
    const filePath = path.join(dir, name);
    const st = await stat(filePath).catch(() => null);
    if (!st) continue;
    const headerId = await readPiSessionHeaderId(filePath, st.mtimeMs);
    if (headerId === sessionId) {
      return { filePath, mtimeMs: st.mtimeMs, size: st.size };
    }
  }
  return null;
}

/**
 * Reads the last assistant message's token usage from the tail of a Pi session `.jsonl` file
 * (bounded O(1) tail read, cached by `mtimeMs + size`). Used as a fallback when Paseo has not
 * yet hydrated `agent.lastUsage` for a migrated or hibernated Pi commander thread.
 */
export async function readPiSessionTailUsage(
  cwd: string | null | undefined,
  sessionId: string | null | undefined,
  piSessionsRoot?: string,
): Promise<{
  usedTokens: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
} | null> {
  if (!cwd || !sessionId) return null;
  const found = await findPiSessionFileForId(cwd, sessionId, piSessionsRoot);
  if (!found || found.size <= 0) return null;

  const cached = piTailUsageCache.get(found.filePath);
  if (cached && cached.mtimeMs === found.mtimeMs && cached.size === found.size) {
    return cached.usage;
  }

  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(found.filePath, "r");
    const readLen = Math.min(found.size, PI_TAIL_READ_BYTES);
    const offset = Math.max(0, found.size - readLen);
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, offset);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const lines = text.split("\n");
    const startIdx = offset > 0 ? 1 : 0;
    let parsedUsage: {
      usedTokens: number;
      inputTokens?: number;
      cachedInputTokens?: number;
      outputTokens?: number;
    } | null = null;

    for (let i = lines.length - 1; i >= startIdx; i -= 1) {
      const line = lines[i]?.trim();
      if (!line || !line.includes('"usage"')) continue;
      try {
        const obj = JSON.parse(line) as {
          type?: string;
          message?: {
            role?: string;
            usage?: {
              input?: number;
              output?: number;
              cacheRead?: number;
              cacheWrite?: number;
              totalTokens?: number;
            };
          };
        };
        if (obj.type !== "message" || obj.message?.role !== "assistant" || !obj.message.usage) {
          continue;
        }
        const u = obj.message.usage;
        const input = typeof u.input === "number" && Number.isFinite(u.input) ? u.input : 0;
        const output = typeof u.output === "number" && Number.isFinite(u.output) ? u.output : 0;
        const cacheRead =
          typeof u.cacheRead === "number" && Number.isFinite(u.cacheRead) ? u.cacheRead : 0;
        const cacheWrite =
          typeof u.cacheWrite === "number" && Number.isFinite(u.cacheWrite) ? u.cacheWrite : 0;
        const total =
          typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens > 0
            ? u.totalTokens
            : input + output + cacheRead + cacheWrite;
        if (total > 0) {
          parsedUsage = {
            usedTokens: total,
            inputTokens: input,
            cachedInputTokens: cacheRead,
            outputTokens: output,
          };
          break;
        }
      } catch {
        // Ignore partial or malformed line
      }
    }

    piTailUsageCache.set(found.filePath, {
      mtimeMs: found.mtimeMs,
      size: found.size,
      usage: parsedUsage,
    });
    return parsedUsage;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

export async function resolveThreadContextUsage(
  agent: {
    provider?: string | null;
    model?: string | null;
    cwd?: string | null;
    runtimeInfo?: { sessionId?: string | null; model?: string | null } | null;
    lastUsage?: {
      inputTokens?: number;
      cachedInputTokens?: number;
      outputTokens?: number;
      totalCostUsd?: number;
      contextWindowMaxTokens?: number;
      contextWindowUsedTokens?: number;
    } | null;
  },
  modelMaxTokensByKey: ReadonlyMap<string, number>,
  piSessionsRoot?: string,
): Promise<ThreadContextUsage | null> {
  const effectiveModel = agent.runtimeInfo?.model || agent.model || "";
  const modelKey = `${agent.provider || ""}::${effectiveModel}`;
  const live = agent.lastUsage;

  const liveUsed =
    typeof live?.contextWindowUsedTokens === "number" &&
    Number.isFinite(live.contextWindowUsedTokens) &&
    live.contextWindowUsedTokens >= 0
      ? live.contextWindowUsedTokens
      : null;
  const liveMax =
    typeof live?.contextWindowMaxTokens === "number" &&
    Number.isFinite(live.contextWindowMaxTokens) &&
    live.contextWindowMaxTokens > 0
      ? live.contextWindowMaxTokens
      : null;

  if (liveUsed !== null) {
    const maxTokens = liveMax ?? modelMaxTokensByKey.get(modelKey) ?? null;
    const percentage =
      maxTokens && maxTokens > 0
        ? Math.min(100, Math.max(0, Math.round((liveUsed / maxTokens) * 100)))
        : null;
    return {
      usedTokens: liveUsed,
      maxTokens,
      percentage,
      totalCostUsd:
        typeof live?.totalCostUsd === "number" && Number.isFinite(live.totalCostUsd)
          ? live.totalCostUsd
          : null,
      inputTokens:
        typeof live?.inputTokens === "number" && Number.isFinite(live.inputTokens)
          ? live.inputTokens
          : null,
      cachedInputTokens:
        typeof live?.cachedInputTokens === "number" && Number.isFinite(live.cachedInputTokens)
          ? live.cachedInputTokens
          : null,
      outputTokens:
        typeof live?.outputTokens === "number" && Number.isFinite(live.outputTokens)
          ? live.outputTokens
          : null,
      source: "live",
    };
  }

  if (agent.provider === "pi" && agent.runtimeInfo?.sessionId) {
    const fallback = await readPiSessionTailUsage(
      agent.cwd,
      agent.runtimeInfo.sessionId,
      piSessionsRoot,
    );
    if (fallback && fallback.usedTokens > 0) {
      const maxTokens = liveMax ?? modelMaxTokensByKey.get(modelKey) ?? null;
      const percentage =
        maxTokens && maxTokens > 0
          ? Math.min(100, Math.max(0, Math.round((fallback.usedTokens / maxTokens) * 100)))
          : null;
      return {
        usedTokens: fallback.usedTokens,
        maxTokens,
        percentage,
        totalCostUsd:
          typeof live?.totalCostUsd === "number" && Number.isFinite(live.totalCostUsd)
            ? live.totalCostUsd
            : null,
        inputTokens: fallback.inputTokens ?? null,
        cachedInputTokens: fallback.cachedInputTokens ?? null,
        outputTokens: fallback.outputTokens ?? null,
        source: "session",
      };
    }
  }

  return null;
}

const COMMANDER_TAIL_FETCH_LIMIT = 24;
const COMMANDER_TAIL_CACHE_MAX = 60;
const commanderTailCache = new Map<
  string,
  {
    updatedAt: string;
    agent: PaseoAgent;
    hasMessages: boolean;
    lastMessageAt: string | null;
    entries: TimelineEntryLike[];
  }
>();

function isActiveCommanderStatus(status: unknown): boolean {
  const st = String(status ?? "");
  return st === "running" || st === "initializing" || st === "waiting";
}

export async function buildMultiHostHubState(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  settings: PersonalBotSettings,
): Promise<{
  bot: {
    hostId: string;
    hostLabel: string;
    workspaceId: string;
    agentId: string;
    status: string;
    provider: string;
    title: string;
    contextUsage?: ThreadContextUsage | null;
  } | null;
  botChats: BotChatThread[];
  hosts: HubHostItem[];
  summary: {
    running: number;
    attention: number;
    idle: number;
    stale: number;
    totalWorkspaces: number;
    totalAgents: number;
    onlineHosts: number;
  };
  dispatchedWorkers: HubWorkerItem[];
  workspaces: HubWorkspaceItem[];
  projects: HubProjectItem[];
  availableProviders: Array<{ id: string; label: string }>;
  resolvedDecisionRules: BotResolvedDecisionRule[];
  pendingDecisions: PendingDecisionItem[];
}> {
  const [{ selfId, selfLabel, hosts }, commanderAgents, availableProviders] = await Promise.all([
    bridge.listKnownHosts(paseo),
    listCommanderAgents(paseo),
    listAvailableProviders(paseo),
  ]);
  const botAgent = commanderAgents[0] ?? null;

  const collectedList = await Promise.all(
    hosts.map((host) =>
      collectFromTargetHost(
        paseo,
        bridge,
        host,
        settings.staleWorkspaceHours,
        host.isSelf ? botAgent?.id : null,
        host.isSelf ? botAgent?.workspaceId : null,
      ),
    ),
  );

  let running = 0;
  let attention = 0;
  let idle = 0;
  let stale = 0;
  let totalAgents = 0;
  const workspaces: HubWorkspaceItem[] = [];
  const dispatchedWorkers: HubWorkerItem[] = [];
  const projects: HubProjectItem[] = [];

  for (const item of collectedList) {
    if (!item) continue;
    running += item.running;
    attention += item.attention;
    idle += item.idle;
    stale += item.stale;
    totalAgents += item.totalAgents;
    workspaces.push(...item.workspaces);
    dispatchedWorkers.push(...item.dispatchedWorkers);
    projects.push(...item.projects);
  }

  workspaces.sort((a, b) => {
    if (a.attentionCount !== b.attentionCount) return b.attentionCount - a.attentionCount;
    if (a.runningCount !== b.runningCount) return b.runningCount - a.runningCount;
    const ta = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
    const tb = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0;
    return tb - ta;
  });

  dispatchedWorkers.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const visibleCommanders = commanderAgents
    .filter((a) => Boolean(a.workspaceId))
    .slice(0, 30);

  const threadTailMeta = await Promise.all(
    visibleCommanders.map(async (a) => {
      const cached = commanderTailCache.get(a.id);
      if (cached && cached.updatedAt === a.updatedAt && !isActiveCommanderStatus(a.status)) {
        return {
          agent: a.lastUsage ? a : cached.agent,
          hasMessages: cached.hasMessages,
          lastMessageAt: cached.lastMessageAt,
          entries: cached.entries,
        };
      }
      try {
        const tail = await paseo.agents.ref(a.id).timeline.refetch({
          direction: "tail",
          projection: "projected",
          limit: COMMANDER_TAIL_FETCH_LIMIT,
        });
        const entries = (tail.entries ?? []) as unknown as TimelineEntryLike[];
        const lastEntry = entries[entries.length - 1];
        const result = {
          agent: tail.agent ?? a,
          hasMessages: entries.length > 0,
          lastMessageAt:
            typeof lastEntry?.timestamp === "string" && lastEntry.timestamp
              ? lastEntry.timestamp
              : entries.length > 0
                ? a.updatedAt
                : null,
          entries,
        };
        if (commanderTailCache.size >= COMMANDER_TAIL_CACHE_MAX && !commanderTailCache.has(a.id)) {
          const oldestKey = commanderTailCache.keys().next().value;
          if (oldestKey) commanderTailCache.delete(oldestKey);
        }
        commanderTailCache.set(a.id, { updatedAt: a.updatedAt, ...result });
        return result;
      } catch {
        return {
          agent: a,
          hasMessages: undefined as boolean | undefined,
          lastMessageAt: null as string | null,
          entries: [] as TimelineEntryLike[],
        };
      }
    }),
  );

  // Build known context-window sizes per `provider::model` from live commander snapshots
  // (e.g. sibling Pi threads on the same model) so migrated/hibernated threads inherit maxTokens.
  const modelMaxTokensByKey = new Map<string, number>();
  for (const tail of threadTailMeta) {
    const ag = tail.agent;
    const maxTok = ag.lastUsage?.contextWindowMaxTokens;
    const model = ag.runtimeInfo?.model || ag.model || "";
    if (typeof maxTok === "number" && Number.isFinite(maxTok) && maxTok > 0 && model) {
      modelMaxTokensByKey.set(`${ag.provider || ""}::${model}`, maxTok);
    }
  }

  const threadContextUsages = await Promise.all(
    threadTailMeta.map((tail) => resolveThreadContextUsage(tail.agent, modelMaxTokensByKey)),
  );

  const botChats: BotChatThread[] = visibleCommanders.map((a, idx) => {
    const meta = getCommanderThreadMeta(a);
    const tail = threadTailMeta[idx];
    const contextUsage = threadContextUsages[idx] ?? null;
    return {
      agentId: a.id,
      workspaceId: a.workspaceId!,
      title:
        a.title ||
        (meta.threadKind === "general"
          ? settings.botName || "Vesper"
          : meta.projectName || "Thread"),
      status: a.status,
      provider: a.model ? `${a.provider}/${a.model}` : a.provider,
      updatedAt: a.updatedAt,
      ...(tail?.hasMessages !== undefined ? { hasMessages: tail.hasMessages } : {}),
      lastMessageAt: tail?.lastMessageAt ?? null,
      threadKind: meta.threadKind,
      projectKey: meta.projectKey,
      projectName: meta.projectName,
      contextUsage,
    };
  });

  const resolvedDecisionRules = await readResolvedDecisionRules();
  const pendingDecisions: PendingDecisionItem[] = [];
  for (let idx = 0; idx < visibleCommanders.length; idx++) {
    const a = visibleCommanders[idx]!;
    const tail = threadTailMeta[idx];
    if (!tail?.entries || tail.entries.length === 0) continue;
    const found = extractPendingDecisionsFromTimeline({
      threadAgentId: a.id,
      entries: tail.entries,
      resolvedDecisionRules,
    });
    for (const item of found) {
      pendingDecisions.push(item);
    }
  }
  pendingDecisions.sort((a, b) => b.timestampMs - a.timestampMs);

  const primaryBotUsage =
    botAgent ? botChats.find((c) => c.agentId === botAgent.id)?.contextUsage ?? null : null;

  return {
    bot:
      botAgent && botAgent.workspaceId
        ? {
            hostId: selfId,
            hostLabel: selfLabel,
            workspaceId: botAgent.workspaceId,
            agentId: botAgent.id,
            status: botAgent.status,
            provider: botAgent.model
              ? `${botAgent.provider}/${botAgent.model}`
              : botAgent.provider,
            title: botAgent.title || settings.botName || "Vesper",
            contextUsage: primaryBotUsage,
          }
        : null,
    botChats,
    hosts,
    summary: {
      running,
      attention,
      idle,
      stale,
      totalWorkspaces: workspaces.length,
      totalAgents,
      onlineHosts: hosts.filter((h) => h.status === "online").length,
    },
    dispatchedWorkers: dispatchedWorkers.slice(0, 30),
    workspaces,
    projects,
    availableProviders,
    resolvedDecisionRules,
    pendingDecisions: pendingDecisions.slice(0, 50),
  };
}

async function resolveModeForProvider(
  api: PaseoApi,
  providerSpec: string,
  policy: WorkerPermissionPolicy,
  explicitModeId?: string,
  readOnly = false,
): Promise<string | undefined> {
  if (explicitModeId?.trim()) return explicitModeId.trim();
  if (!readOnly && policy === "default") return undefined;
  try {
    const snap = await api.providers.snapshot();
    const providerId = extractProviderId(providerSpec);
    const entry = (snap.entries ?? []).find((e) => e.provider === providerId);
    if (readOnly) {
      return pickReadOnlyModeId(entry?.modes, explicitModeId);
    }
    return pickWorkerModeId(entry?.modes, policy, explicitModeId);
  } catch {
    return undefined;
  }
}

/**
 * Paseo renders worker `user_message` bubbles as plain text (no Markdown formatting).
 * Strip noisy inline Markdown syntax (`**bold**`, `` `code` ``, `### Heading`, `[a](url)`, `---`)
 * from prose outside fenced code blocks so worker tabs read cleanly like natural teammate chat,
 * while preserving paths, globs (`*.ts`), dunder identifiers (`__init__`), `#project` tags,
 * and multi-line fenced code blocks verbatim.
 */
export function cleanWorkerPromptText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";

  const fencePattern = /(^```[^\n]*\n[\s\S]*?^```[ \t]*$)/gm;
  const segments = normalized.split(fencePattern);

  const cleaned = segments
    .map((segment, idx) => {
      // Odd indices are captured multi-line fenced code blocks — keep verbatim.
      if (idx % 2 === 1) return segment;
      let text = segment;
      // 1. Inline code backticks (single-line only)
      text = text.replace(/`([^`\n]+)`/g, "$1");
      // 2. Markdown links [label](url) -> label (url) or url
      text = text.replace(
        /\[([^\]\n]+)\]\(((?:https?|file|paseo):\/\/[^)\s]+)\)/g,
        (_m, label: string, url: string) =>
          label.trim() === url.trim() ? url.trim() : `${label.trim()} (${url.trim()})`,
      );
      // 3. Bold **text** (preserve single * globs and __dunder__ identifiers)
      text = text.replace(
        /\*\*((?:(?!\*\*)[^\n])+?)\*\*/g,
        (_m, inner: string) => inner.trim(),
      );
      // 4. Markdown headings at line start (# Heading -> Heading; keeps #tag intact)
      text = text.replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, "$1");
      // 5. Standalone horizontal rules
      text = text.replace(/^[ \t]*(?:---+|\*\*\*+)[ \t]*$/gm, "");
      return text;
    })
    .join("");

  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}

const ZH_RELAY_PREFIX_RE =
  /(?:^|[\s，。！？；：、（）()【】[\]「」『』《》—\-·])(用户(?:这边|那边)?(?:(?:正在|刚|刚刚|刚才|目前|现在|已经|已|最新|刚才)?(?:需要你|要你|让你|请你|叫你|拍板|确认|同意|批准|采纳|选定|选择了|选了|决定|定下|试用|反馈|提到|提出|提了|指出|指的|指的是|说|问|觉得|感觉|认为|发现|看到|希望|想要|想让|想看|想了解|想评估|要求|指示|补充|纠正|纠偏|强调|提醒|给了|发了|贴了|发来|传了|问一下|让我们)|(?:正在|刚|刚刚|刚才|目前|现在|已经|已)测试)|(?:按|根据|照)用户(?:要求|指示|意思|决定|拍板|反馈|原话)|用户(?:的原话|的意思|的意图|的决定|的拍板|的偏好|的补充|的纠偏))/;

const EN_RELAY_PREFIX_RE =
  /\b(the user(?:\s+(?:wants|asked|asks|would like|needs|is trying|is testing|tried|decided|confirmed|approved|chose|selected|picked|prefers|feels|thinks|noticed|found|spotted|mentioned|said|says|pointed out|means|meant|referred to|is referring to|requested|proposed|suggested|added|clarified|corrected|shared|sent|pasted|provided|expects)\b|'s\s+(?:request|intent|goal|requirement|feedback|decision|preference)\b)|(?:per|as requested by)\s+the user(?:'s)?\b)/i;

/**
 * Detects stiff third-person relay phrasing where Commander refers to the human operator as
 * "用户" / "the user" when briefing a worker (e.g. "用户正在试用…", "用户已拍板…", "用户指的…",
 * "The user wants you to…"), while allowing legitimate product-domain references to end-users
 * (e.g. "帮助用户跨版本分析", "用户登录失败", "终端用户权限").
 *
 * Ignores fenced code blocks and returns the matched offending snippet, or null if clean.
 */
export function detectThirdPersonRelayPrompt(raw: string): string | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return null;

  const fencePattern = /(^```[^\n]*\n[\s\S]*?^```[ \t]*$)/gm;
  const segments = normalized.split(fencePattern);
  for (let idx = 0; idx < segments.length; idx += 2) {
    const prose = segments[idx] ?? "";
    const zhMatch = ZH_RELAY_PREFIX_RE.exec(prose);
    if (zhMatch?.[1]) return zhMatch[1];
    const enMatch = EN_RELAY_PREFIX_RE.exec(prose);
    if (enMatch?.[1]) return enMatch[1];
  }
  return null;
}

export function buildRelayPromptRejectionMessage(matchedSnippet: string): string {
  return (
    `Rejected worker prompt: detected third-person relay phrasing ("${matchedSnippet}"). ` +
    `Do NOT refer to the human as "用户" / "the user" when briefing a worker. ` +
    `Rewrite the prompt directly in natural first/second person ("我们…", "我这边…", "帮我…", or state the situation/decision directly without mentioning "用户") and call this tool again. ` +
    `(If referring to end-users of an app/dashboard, phrase it as "终端用户" / "访客" / "使用者" rather than third-person relay.)`
  );
}

export function frameWorkerPrompt(
  prompt: string,
  settings: PersonalBotSettings,
  riskLevel: TaskRiskLevel,
  verificationCriteria?: string,
): string {
  const parts = [cleanWorkerPromptText(prompt)];
  const cleanCriteria = verificationCriteria ? cleanWorkerPromptText(verificationCriteria) : "";
  if (cleanCriteria) {
    parts.push("", `Done when: ${cleanCriteria}`);
  }
  if ((settings.senseGuard ?? "balanced") !== "off" && riskLevel !== "low") {
    parts.push(
      "",
      "At the end of your reply, briefly note:",
      "- Verified: commands/checks run and observed results (plus any gap).",
      "- Tradeoffs/Assumptions: only non-obvious defaults you chose (omit if none).",
    );
  }
  return parts.join("\n");
}

function toWorktreeSlug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || `task-${crypto.randomUUID().slice(0, 6)}`;
}

async function dispatchDirectOnApi(input: {
  api: PaseoApi;
  settings: PersonalBotSettings;
  botAgentId: string;
  workspaceId?: string;
  projectPathOrId?: string;
  taskTitle: string;
  prompt: string;
  riskLevel: TaskRiskLevel;
  readOnly?: boolean;
  verificationCriteria?: string;
  isolation?: WorkspaceIsolationMode;
  worktreeAction?: WorktreeAction;
  baseBranch?: string;
  branchName?: string;
  providerOverride?: string;
  thinkingOptionIdOverride?: string;
  modeIdOverride?: string;
  onBeforeSend?: (agentId: string) => void;
  onSendFailed?: (agentId: string) => void;
}): Promise<{
  workspaceId: string;
  workspaceName: string;
  workspaceDirectory?: string;
  worktreeCreated: boolean;
  branchName?: string;
  agentId: string;
  provider: string;
  thinkingOptionId?: string;
  modeId?: string;
  readOnly?: boolean;
}> {
  const {
    api,
    settings,
    botAgentId,
    workspaceId,
    projectPathOrId,
    taskTitle,
    prompt,
    riskLevel,
    readOnly = false,
    verificationCriteria,
    isolation = "auto",
    worktreeAction = "branch-off",
    baseBranch,
    branchName,
    providerOverride,
    thinkingOptionIdOverride,
    modeIdOverride,
    onBeforeSend,
    onSendFailed,
  } = input;

  let workspace: Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>;
  let workspaceName: string;
  let workspaceDirectory: string | undefined;
  let worktreeCreated = false;
  let resolvedBranchName: string | undefined = branchName?.trim() || undefined;

  if (workspaceId?.trim()) {
    const ref = api.workspaces.ref(workspaceId.trim());
    const snap = await ref.refresh().catch(() => null);
    workspace = ref;
    workspaceDirectory = snap?.workspaceDirectory ?? undefined;
    workspaceName =
      snap?.title ||
      snap?.projectDisplayName ||
      ref.name ||
      (snap?.workspaceDirectory ? path.basename(snap.workspaceDirectory) : workspaceId.trim());
  } else {
    let targetDir = (projectPathOrId ?? "").trim();
    if (!targetDir) {
      throw new Error("Either workspaceId or project must be provided.");
    }
    let projectName = path.basename(targetDir) || targetDir;
    let matchedProjectId: string | undefined;

    try {
      const projectList = await api.projects.list();
      const matched = projectList.projects.find(
        (p) =>
          p.projectId === targetDir ||
          p.projectDisplayName.toLowerCase() === targetDir.toLowerCase() ||
          p.projectRootPath === targetDir,
      );
      if (matched) {
        targetDir = matched.projectRootPath;
        projectName = matched.projectDisplayName;
        matchedProjectId = matched.projectId;
      }
    } catch {
      // Proceed with direct path
    }

    if (targetDir.startsWith("~")) {
      targetDir = path.join(os.homedir(), targetDir.slice(1));
    }

    const shouldCreateWorktree = shouldCreateWorktreeForDispatch({
      isolation,
      riskLevel,
      readOnly,
      branchName,
      baseBranch,
    });

    if (shouldCreateWorktree) {
      const slug = toWorktreeSlug(branchName?.trim() || taskTitle);
      try {
        workspace = await api.workspaces.create({
          title: taskTitle.slice(0, 64),
          source: {
            kind: "worktree",
            cwd: targetDir,
            ...(matchedProjectId ? { projectId: matchedProjectId } : {}),
            action: worktreeAction,
            ...(baseBranch?.trim() ? { baseBranch: baseBranch.trim() } : {}),
            ...(branchName?.trim()
              ? worktreeAction === "checkout"
                ? { refName: branchName.trim() }
                : { branchName: branchName.trim() }
              : {}),
            worktreeSlug: slug,
          },
        });
        const snap = await workspace.refresh().catch(() => null);
        workspaceDirectory = snap?.workspaceDirectory ?? undefined;
        workspaceName = snap?.title || workspace.name || `${projectName} · ${slug}`;
        const snapBranch =
          snap && "branch" in snap && typeof snap.branch === "string" && snap.branch.trim()
            ? snap.branch.trim()
            : undefined;
        if (snapBranch) resolvedBranchName = snapBranch;
        worktreeCreated = true;
      } catch (err) {
        if (isolation === "worktree") {
          throw err;
        }
        // In auto mode (e.g. non-git folder), gracefully fall back to main directory workspace
        workspace = await api.workspaces.open(targetDir);
        workspaceDirectory = targetDir;
        workspaceName = workspace.name || projectName;
      }
    } else {
      workspace = await api.workspaces.open(targetDir);
      workspaceDirectory = targetDir;
      workspaceName = workspace.name || projectName;
    }
  }

  const provider = await resolvePreferredProvider(
    api,
    providerOverride?.trim() || settings.workerProvider || settings.provider,
  );
  const modeId = await resolveModeForProvider(
    api,
    provider,
    settings.workerPermissionMode ?? "auto",
    modeIdOverride,
    readOnly,
  );
  const toolPolicy = readOnly
    ? buildReadOnlyToolPolicy(settings.botName || "Vesper")
    : undefined;

  const thinkingOptionId = thinkingOptionIdOverride?.trim() || undefined;
  const worker = await workspace.agents.create({
    config: {
      provider,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(modeId ? { modeId } : {}),
      ...(toolPolicy ? { toolPolicy } : {}),
    },
    title: taskTitle,
    labels: {
      [BOT_DISPATCHED_BY_LABEL]: botAgentId,
      [BOT_TASK_TITLE_LABEL]: taskTitle.slice(0, 120),
      [BOT_RISK_LEVEL_LABEL]: riskLevel,
    },
  });

  onBeforeSend?.(worker.id);
  try {
    await worker.send(frameWorkerPrompt(prompt, settings, riskLevel, verificationCriteria));
  } catch (error) {
    onSendFailed?.(worker.id);
    throw error;
  }

  return {
    workspaceId: workspace.id,
    workspaceName,
    workspaceDirectory,
    worktreeCreated,
    branchName: resolvedBranchName,
    agentId: worker.id,
    provider,
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    modeId,
    ...(readOnly ? { readOnly: true } : {}),
  };
}

export async function dispatchWorkerAcrossHosts(input: {
  paseo: PaseoApi;
  bridge: MultiHostBridge;
  settings: PersonalBotSettings;
  botAgentId: string;
  /** Optional thread ID where the initial "running" dispatch card should be appended (defaults to botAgentId). */
  cardBotAgentId?: string;
  hostQuery?: string;
  workspaceId?: string;
  projectPathOrId?: string;
  taskTitle: string;
  prompt: string;
  riskLevel?: TaskRiskLevel;
  readOnly?: boolean;
  verificationCriteria?: string;
  isolation?: WorkspaceIsolationMode;
  worktreeAction?: WorktreeAction;
  baseBranch?: string;
  branchName?: string;
  profileId?: string;
  providerOverride?: string;
  thinkingOptionIdOverride?: string;
  modeIdOverride?: string;
  onRemoteDispatched?: (worker: {
    hostId: string;
    hostLabel: string;
    workspaceId: string;
    workspaceName: string;
    agentId: string;
    botAgentId: string;
    taskTitle: string;
    riskLevel: TaskRiskLevel;
    provider: string;
    dispatchedPrompt?: string;
  }) => void;
  onLocalDispatched?: (worker: { hostId: string; agentId: string; botAgentId: string }) => void;
  onLocalDispatchFailed?: (agentId: string) => void;
}): Promise<{
  hostId: string;
  hostLabel: string;
  workspaceId: string;
  workspaceName: string;
  workspaceDirectory?: string;
  worktreeCreated?: boolean;
  branchName?: string;
  agentId: string;
  provider: string;
  thinkingOptionId?: string;
  profileId?: string;
  profileName?: string;
  readOnly?: boolean;
}> {
  const {
    paseo,
    bridge,
    settings,
    botAgentId,
    cardBotAgentId,
    hostQuery,
    workspaceId,
    projectPathOrId,
    taskTitle,
    prompt,
    readOnly = false,
    verificationCriteria,
    isolation,
    worktreeAction,
    baseBranch,
    branchName,
    profileId,
    providerOverride,
    thinkingOptionIdOverride,
    modeIdOverride,
  } = input;
  const riskLevel: TaskRiskLevel = input.riskLevel ?? "medium";

  let targetHost: HubHostItem | null = null;
  if (hostQuery?.trim()) {
    targetHost = await bridge.resolveHost(paseo, hostQuery);
    if (!targetHost) {
      throw new Error(`Host "${hostQuery}" not found. Run personal_bot_overview to list online hosts.`);
    }
  } else {
    // Auto-locate which host owns the existing workspaceId or named project.
    const hub = await buildMultiHostHubState(paseo, bridge, settings);
    if (workspaceId?.trim()) {
      const matchedWs = hub.workspaces.find((w) => w.id === workspaceId.trim());
      if (matchedWs) {
        targetHost = hub.hosts.find((h) => h.serverId === matchedWs.hostId) ?? null;
      }
    }
    if (!targetHost && projectPathOrId?.trim()) {
      const q = projectPathOrId.trim().toLowerCase();
      const matchedProject = hub.projects.find(
        (p) =>
          p.id === projectPathOrId.trim() ||
          p.displayName.toLowerCase() === q ||
          p.rootPath === projectPathOrId.trim(),
      );
      if (matchedProject) {
        targetHost = hub.hosts.find((h) => h.serverId === matchedProject.hostId) ?? null;
      }
    }
    if (!targetHost) {
      targetHost = hub.hosts.find((h) => h.isSelf) ?? hub.hosts[0] ?? null;
    }
  }

  if (!targetHost) {
    throw new Error("No target host available.");
  }
  if (targetHost.status !== "online") {
    throw new Error(`Target host "${targetHost.label}" is currently ${targetHost.status}.`);
  }

  const routing = resolveWorkerProfileRouting({
    settings,
    hostId: targetHost.serverId,
    profileId,
    riskLevel,
    providerOverride,
    thinkingOptionIdOverride,
  });
  const effectiveProviderOverride = routing.provider || undefined;
  const effectiveThinkingOptionId = routing.thinkingOptionId || undefined;

  let result: {
    workspaceId: string;
    workspaceName: string;
    workspaceDirectory?: string;
    worktreeCreated?: boolean;
    branchName?: string;
    agentId: string;
    provider: string;
    thinkingOptionId?: string;
    modeId?: string;
  };

  const framedPrompt = frameWorkerPrompt(prompt, settings, riskLevel, verificationCriteria);

  if (targetHost.transport === "self") {
    result = await dispatchDirectOnApi({
      api: paseo,
      settings,
      botAgentId,
      workspaceId,
      projectPathOrId,
      taskTitle,
      prompt,
      riskLevel,
      readOnly,
      verificationCriteria,
      isolation,
      worktreeAction,
      baseBranch,
      branchName,
      providerOverride: effectiveProviderOverride,
      thinkingOptionIdOverride: effectiveThinkingOptionId,
      modeIdOverride,
      onBeforeSend: (agentId) =>
        input.onLocalDispatched?.({ hostId: targetHost.serverId, agentId, botAgentId }),
      onSendFailed: (agentId) => input.onLocalDispatchFailed?.(agentId),
    });
  } else if (targetHost.transport === "daemon") {
    const remoteApi = await paseo.hosts.client(targetHost.serverId);
    result = await dispatchDirectOnApi({
      api: remoteApi,
      settings,
      botAgentId,
      workspaceId,
      projectPathOrId,
      taskTitle,
      prompt,
      riskLevel,
      readOnly,
      verificationCriteria,
      isolation,
      worktreeAction,
      baseBranch,
      branchName,
      providerOverride: effectiveProviderOverride,
      thinkingOptionIdOverride: effectiveThinkingOptionId,
      modeIdOverride,
    });
  } else {
    result = await bridge.callClientBridge(
      targetHost.serverId,
      "dispatch-worker",
      {
        botAgentId,
        ...(workspaceId?.trim() ? { workspaceId: workspaceId.trim() } : {}),
        ...(projectPathOrId?.trim() ? { projectPathOrId: projectPathOrId.trim() } : {}),
        taskTitle,
        prompt: framedPrompt,
        riskLevel,
        ...(readOnly ? { readOnly: true, botName: settings.botName || "Vesper" } : {}),
        ...(isolation ? { isolation } : {}),
        ...(worktreeAction ? { worktreeAction } : {}),
        ...(baseBranch?.trim() ? { baseBranch: baseBranch.trim() } : {}),
        ...(branchName?.trim() ? { branchName: branchName.trim() } : {}),
        providerOverride:
          effectiveProviderOverride || settings.workerProvider || settings.provider,
        ...(effectiveThinkingOptionId
          ? { thinkingOptionId: effectiveThinkingOptionId }
          : {}),
        workerPermissionMode: settings.workerPermissionMode ?? "auto",
        ...(modeIdOverride?.trim() ? { modeIdOverride: modeIdOverride.trim() } : {}),
      },
      90_000,
    );
  }

  await appendDispatchCard(paseo, cardBotAgentId || botAgentId, {
    taskTitle,
    hostId: targetHost.serverId,
    hostLabel: targetHost.label,
    workspaceId: result.workspaceId,
    workspaceName: result.workspaceName,
    agentId: result.agentId,
    status: "running",
    provider: result.provider,
    ...(result.thinkingOptionId ? { thinkingOptionId: result.thinkingOptionId } : {}),
    ...(routing.matchedProfile ? { profileName: routing.matchedProfile.name } : {}),
  });

  if (!targetHost.isSelf) {
    input.onRemoteDispatched?.({
      hostId: targetHost.serverId,
      hostLabel: targetHost.label,
      workspaceId: result.workspaceId,
      workspaceName: result.workspaceName,
      agentId: result.agentId,
      botAgentId,
      taskTitle,
      riskLevel,
      provider: result.provider,
      dispatchedPrompt: framedPrompt,
    });
  }

  return {
    hostId: targetHost.serverId,
    hostLabel: targetHost.label,
    ...result,
    ...(routing.matchedProfile
      ? { profileId: routing.matchedProfile.id, profileName: routing.matchedProfile.name }
      : {}),
  };
}

const DEFAULT_INSPECT_MAX_CHARS = 8_000;
const FULL_TEXT_MAX_CHARS = 32_000;
const MAX_INSPECT_TOTAL_CHARS = 40_000;

function formatInspectMessages(
  entries: Array<{ item: { type: string; text?: unknown } }>,
  options?: { maxChars?: number; fullText?: boolean },
) {
  const rawMax = options?.fullText
    ? FULL_TEXT_MAX_CHARS
    : typeof options?.maxChars === "number" && Number.isFinite(options.maxChars)
      ? Math.max(400, Math.min(FULL_TEXT_MAX_CHARS, Math.floor(options.maxChars)))
      : DEFAULT_INSPECT_MAX_CHARS;

  const filtered = entries.filter(
    (e) => e.item.type === "assistant_message" || e.item.type === "user_message",
  );

  // Allocate budget from newest to oldest so the latest assistant report is always preserved first
  let remainingTotal = MAX_INSPECT_TOTAL_CHARS;
  const formattedReversed = [...filtered].reverse().map((e, revIdx) => {
    const full = typeof e.item.text === "string" ? e.item.text : "";
    const perMsgCap = revIdx === 0 ? rawMax : Math.min(rawMax, 4_000);
    const budget = Math.max(0, Math.min(perMsgCap, remainingTotal));
    const truncated = full.length > budget;
    const sliced = truncated ? full.slice(0, budget) : full;
    remainingTotal = Math.max(0, remainingTotal - sliced.length);
    const omitted = full.length - sliced.length;
    return {
      type: e.item.type,
      text: truncated
        ? `${sliced}\n… [truncated, ${omitted} chars omitted — call personal_bot_inspect_worker with fullText: true or higher maxChars]`
        : sliced,
      ...(truncated ? { tailText: full.slice(-280) } : {}),
      totalChars: full.length,
      truncated,
    };
  });

  return formattedReversed.reverse();
}

// Short-lived shared snapshot of a host's active agent list for the subagent scan below.
// The worker monitor inspects every tracked worker sequentially each 5s poll; without this
// each inspect pulled the host's full active agent list (N workers -> N full lists per tick).
const ACTIVE_AGENT_LIST_TTL_MS = 2_000;
type ActiveAgentList = Awaited<ReturnType<PaseoApi["agents"]["list"]>>;
const activeAgentListCache = new WeakMap<object, { at: number; promise: Promise<ActiveAgentList> }>();

function listActiveAgentsShared(api: PaseoApi): Promise<ActiveAgentList> {
  const now = Date.now();
  const cached = activeAgentListCache.get(api);
  if (cached && now - cached.at < ACTIVE_AGENT_LIST_TTL_MS) return cached.promise;
  const promise = api.agents.list({
    scope: "active",
    includeBackground: true,
  } as Parameters<typeof api.agents.list>[0]);
  activeAgentListCache.set(api, { at: now, promise });
  promise.catch(() => {
    if (activeAgentListCache.get(api)?.promise === promise) activeAgentListCache.delete(api);
  });
  return promise;
}

async function inspectDirectOnApi(
  api: PaseoApi,
  agentId: string,
  options?: { maxChars?: number; fullText?: boolean; messageLimit?: number },
) {
  const handle = api.agents.ref(agentId);
  const refreshed = await handle.refresh();
  if (!refreshed?.agent) return null;
  const tailLimit =
    typeof options?.messageLimit === "number" && Number.isFinite(options.messageLimit)
      ? Math.max(2, Math.min(30, Math.floor(options.messageLimit)))
      : 8;
  const tail = await handle.timeline
    .refetch({ direction: "tail", limit: tailLimit })
    .catch(() => null);
  const recentMessages = formatInspectMessages(
    (tail?.entries ?? []) as Array<{ item: { type: string; text?: unknown } }>,
    options,
  );

  let activeSubagentCount = 0;
  let latestSubagentUpdatedAt: string | null = null;
  try {
    const activeList = await listActiveAgentsShared(api);
    for (const entry of activeList.entries) {
      const child = entry.agent;
      if (child.archivedAt || child.id === refreshed.agent.id) continue;
      if (getDelegatedParentAgentId(child) !== refreshed.agent.id) continue;
      if (child.updatedAt) {
        if (
          !latestSubagentUpdatedAt ||
          Date.parse(child.updatedAt) > Date.parse(latestSubagentUpdatedAt)
        ) {
          latestSubagentUpdatedAt = child.updatedAt;
        }
      }
      if (
        child.status === "running" ||
        child.status === "initializing" ||
        (child.pendingPermissions?.length ?? 0) > 0
      ) {
        activeSubagentCount++;
      }
    }
  } catch {
    // Best-effort subagent activity count
  }

  const pendingList = refreshed.agent.pendingPermissions ?? [];
  const hasQuestionPermission = pendingList.some((p) => isStructuredQuestionPermission(p));
  const allPendingAreQuestions =
    pendingList.length > 0 && pendingList.every((p) => isStructuredQuestionPermission(p));

  return {
    agentId: refreshed.agent.id,
    workspaceId: refreshed.agent.workspaceId ?? null,
    cwd: refreshed.agent.cwd ?? null,
    provider: refreshed.agent.provider ?? null,
    model: refreshed.agent.model ?? null,
    labels: refreshed.agent.labels ?? {},
    archivedAt: refreshed.agent.archivedAt ?? null,
    title: refreshed.agent.title,
    status: refreshed.agent.status,
    requiresAttention: refreshed.agent.requiresAttention,
    attentionReason: refreshed.agent.attentionReason,
    pendingPermissions: pendingList.length,
    hasQuestionPermission,
    allPendingAreQuestions,
    backgroundWorkCount: refreshed.agent.backgroundWork?.count ?? 0,
    activeSubagentCount,
    latestSubagentUpdatedAt,
    updatedAt: refreshed.agent.updatedAt,
    lastUserMessageAt:
      (refreshed.agent as { lastUserMessageAt?: string | null }).lastUserMessageAt ?? null,
    recentMessages,
  };
}

export interface RecentMessagePreviewInput {
  type?: string;
  text?: string;
  tailText?: string;
  truncated?: boolean;
}

/**
 * Summarizes the latest conversation turn for cleanup audits, preserving BOTH the
 * opening and the closing tail of long messages so unanswered questions or pending
 * user prompts at the end of an assistant reply are never lost.
 */
export function formatConversationPreview(
  recentMessages: readonly RecentMessagePreviewInput[],
): {
  observedMessages: number;
  lastMessageRole: "assistant" | "user" | null;
  lastMessagePreview: string | null;
} {
  const valid = recentMessages.filter(
    (m) =>
      (m.type === "assistant_message" || m.type === "user_message") &&
      typeof m.text === "string" &&
      m.text.trim().length > 0,
  );
  if (valid.length === 0) {
    return {
      observedMessages: 0,
      lastMessageRole: null,
      lastMessagePreview: null,
    };
  }
  const last = valid[valid.length - 1]!;
  const lastMessageRole = last.type === "assistant_message" ? "assistant" : "user";
  const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
  const rawText = normalize(last.text ?? "");
  const rawTail = typeof last.tailText === "string" ? normalize(last.tailText) : "";

  let preview: string;
  if (last.truncated && rawTail) {
    const cleanHead = rawText.replace(/… \[truncated,[\s\S]*$/, "").trim().slice(0, 120);
    const cleanTail = rawTail.slice(-220);
    preview = cleanHead ? `${cleanHead} … ${cleanTail}` : cleanTail;
  } else if (rawText.length <= 360) {
    preview = rawText;
  } else {
    preview = `${rawText.slice(0, 130)} … ${rawText.slice(-210)}`;
  }

  return {
    observedMessages: valid.length,
    lastMessageRole,
    lastMessagePreview: preview || null,
  };
}

export async function enrichHubWorkspacesWithLastReplies(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  workspaces: HubWorkspaceItem[],
  inspectFn: typeof inspectWorkerAcrossHosts = inspectWorkerAcrossHosts,
): Promise<HubWorkspaceItem[]> {
  const targets: Array<{
    wsIdx: number;
    agIdx: number;
    hostId: string;
    agentId: string;
  }> = [];

  for (let wsIdx = 0; wsIdx < workspaces.length; wsIdx++) {
    const ws = workspaces[wsIdx]!;
    const agents = ws.agents ?? [];
    for (let agIdx = 0; agIdx < agents.length; agIdx++) {
      const ag = agents[agIdx]!;
      if (ag.status === "running") continue;
      targets.push({ wsIdx, agIdx, hostId: ws.hostId, agentId: ag.agentId });
    }
  }

  if (targets.length === 0) return workspaces;

  const cloned: HubWorkspaceItem[] = workspaces.map((ws) => ({
    ...ws,
    ...(ws.agents ? { agents: ws.agents.map((ag) => ({ ...ag })) } : {}),
  }));

  const CONCURRENCY = 5;
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const item = targets[cursor++]!;
      const detail = await inspectFn(paseo, bridge, {
        hostQuery: item.hostId,
        agentId: item.agentId,
        messageLimit: 4,
        maxChars: 600,
      }).catch(() => null);
      if (!detail) continue;
      const rec = detail as Record<string, unknown>;
      const recent = Array.isArray(rec.recentMessages)
        ? (rec.recentMessages as RecentMessagePreviewInput[])
        : [];
      const summary = formatConversationPreview(recent);
      const targetAgent = cloned[item.wsIdx]?.agents?.[item.agIdx];
      if (targetAgent) {
        targetAgent.observedMessages = summary.observedMessages;
        targetAgent.lastMessageRole = summary.lastMessageRole;
        targetAgent.lastMessagePreview = summary.lastMessagePreview;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker()),
  );

  return cloned;
}

export async function inspectWorkerAcrossHosts(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  input: {
    hostQuery?: string;
    agentId: string;
    maxChars?: number;
    fullText?: boolean;
    messageLimit?: number;
  },
) {
  // One host directory lookup per inspect (resolveHost() would list all hosts a second time).
  const { hosts } = await bridge.listKnownHosts(paseo);
  const trimmedHost = input.hostQuery?.trim() ?? "";
  const candidates = trimmedHost
    ? [findKnownHost(hosts, trimmedHost)].filter((h): h is HubHostItem => Boolean(h))
    : hosts.filter((h) => h.status === "online");

  const inspectOpts = {
    maxChars: input.maxChars,
    fullText: input.fullText,
    messageLimit: input.messageLimit,
  };

  for (const host of candidates) {
    if (host.status !== "online") continue;
    try {
      let detail: Record<string, unknown> | null = null;
      if (host.transport === "self") {
        detail = await inspectDirectOnApi(paseo, input.agentId, inspectOpts);
      } else if (host.transport === "daemon") {
        const remoteApi = await paseo.hosts.client(host.serverId);
        detail = await inspectDirectOnApi(remoteApi, input.agentId, inspectOpts);
      } else {
        detail = await bridge.callClientBridge<Record<string, unknown> | null>(
          host.serverId,
          "inspect-worker",
          {
            agentId: input.agentId,
            ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
            ...(input.fullText !== undefined ? { fullText: input.fullText } : {}),
            ...(input.messageLimit !== undefined ? { messageLimit: input.messageLimit } : {}),
          },
        );
      }
      if (detail) {
        return { hostId: host.serverId, hostLabel: host.label, ...detail };
      }
    } catch {
      // Try next host
    }
  }

  // Fallback for plugin-reload / reconnect windows where hostBridgeSub is already live
  // but registerAppHostsRpc has not re-populated bridge.appHosts yet.
  if (candidates.length === 0 && trimmedHost && bridge.hasClientBridge()) {
    try {
      const detail = await bridge.callClientBridge<Record<string, unknown> | null>(
        trimmedHost,
        "inspect-worker",
        {
          agentId: input.agentId,
          ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
          ...(input.fullText !== undefined ? { fullText: input.fullText } : {}),
          ...(input.messageLimit !== undefined ? { messageLimit: input.messageLimit } : {}),
        },
      );
      if (detail) {
        return { hostId: trimmedHost, hostLabel: trimmedHost, ...detail };
      }
    } catch {
      // Host unavailable on client bridge
    }
  }

  return null;
}

export interface TrackedWorkerSummary {
  hostId: string;
  hostLabel: string;
  workspaceId: string;
  workspaceName: string;
  projectName?: string | null;
  botAgentId?: string;
  agentId: string;
  taskTitle: string;
  provider: string;
  lastStatus: DispatchCardStatus;
  startedAt: number;
  observedRunning?: boolean;
}

function sanitizeWorkerDisplayTitle(
  rawTitle: string | undefined,
  workspaceName: string,
  agentId: string,
): string {
  const trimmed = (rawTitle ?? "").trim();
  const isSlashOnly = /^\/[a-z0-9_-]+(?:\s+.*)?$/i.test(trimmed) && trimmed.length <= 24;
  if (!trimmed || isSlashOnly) {
    return workspaceName ? `${workspaceName} · ${agentId.slice(0, 7)}` : agentId.slice(0, 7);
  }
  return trimmed;
}

/**
 * Merges workers actively managed/tracked by RemoteWorkerMonitor (including pre-existing
 * user-created agents that Personal Bot took over via personal_bot_message_worker and
 * therefore lack BOT_DISPATCHED_BY_LABEL) into hub.dispatchedWorkers with live status.
 */
export function mergeTrackedWorkersIntoHub<
  THub extends {
    dispatchedWorkers: HubWorkerItem[];
    workspaces: HubWorkspaceItem[];
  },
>(hub: THub, trackedWorkers: readonly TrackedWorkerSummary[], nowMs = Date.now()): THub {
  const liveAgentByKey = new Map<
    string,
    {
      hostId: string;
      hostLabel: string;
      workspaceId: string;
      workspaceName: string;
      projectName: string | null;
      agent: NonNullable<HubWorkspaceItem["agents"]>[number];
    }
  >();

  for (const ws of hub.workspaces) {
    for (const ag of ws.agents ?? []) {
      liveAgentByKey.set(`${ws.hostId}:${ag.agentId}`, {
        hostId: ws.hostId,
        hostLabel: ws.hostLabel,
        workspaceId: ws.id,
        workspaceName: ws.title,
        projectName: ws.projectName || null,
        agent: ag,
      });
    }
  }

  const merged = new Map<string, HubWorkerItem>();
  for (const w of hub.dispatchedWorkers) {
    const key = `${w.hostId}:${w.agentId}`;
    const live = liveAgentByKey.get(key);
    merged.set(key, {
      ...w,
      projectName: w.projectName ?? live?.projectName ?? null,
      taskTitle: sanitizeWorkerDisplayTitle(w.taskTitle, w.workspaceName, w.agentId),
    });
  }

  // Unified ownership: surface ALL currently active (running / needs_input) sessions across
  // every host — including user-created and CLI-imported sessions — so the user never has to
  // mentally track "Bot-dispatched vs. my own sessions".
  for (const [key, live] of liveAgentByKey.entries()) {
    if (merged.has(key)) continue;
    if (live.agent.status !== "running" && live.agent.status !== "needs_input") continue;
    merged.set(key, {
      hostId: live.hostId,
      hostLabel: live.hostLabel,
      agentId: live.agent.agentId,
      workspaceId: live.workspaceId,
      workspaceName: live.workspaceName,
      projectName: live.projectName,
      taskTitle: sanitizeWorkerDisplayTitle(
        live.agent.title,
        live.workspaceName,
        live.agent.agentId,
      ),
      provider: live.agent.provider,
      status: live.agent.status,
      updatedAt: live.agent.updatedAt,
    });
  }

  for (const t of trackedWorkers) {
    const key = `${t.hostId}:${t.agentId}`;
    const live = liveAgentByKey.get(key);
    const justStarted = !t.observedRunning && nowMs - t.startedAt < 15_000;

    if (merged.has(key)) {
      const existing = merged.get(key)!;
      merged.set(key, {
        ...existing,
        projectName: existing.projectName ?? live?.projectName ?? null,
        botAgentId: t.botAgentId || existing.botAgentId || null,
        ...(justStarted && existing.status === "idle" ? { status: "running" as const } : {}),
      });
      continue;
    }

    if (live) {
      const status: DispatchCardStatus =
        justStarted && live.agent.status === "idle" ? "running" : live.agent.status;
      merged.set(key, {
        hostId: live.hostId,
        hostLabel: live.hostLabel || t.hostLabel,
        agentId: t.agentId,
        workspaceId: live.workspaceId || t.workspaceId,
        workspaceName: live.workspaceName || t.workspaceName,
        projectName: live.projectName,
        botAgentId: t.botAgentId || null,
        taskTitle: sanitizeWorkerDisplayTitle(
          live.agent.title || t.taskTitle,
          live.workspaceName || t.workspaceName,
          t.agentId,
        ),
        provider: live.agent.provider || t.provider,
        status,
        updatedAt: live.agent.updatedAt || new Date(t.startedAt).toISOString(),
      });
    } else if (t.lastStatus === "running" || t.lastStatus === "needs_input" || justStarted) {
      merged.set(key, {
        hostId: t.hostId,
        hostLabel: t.hostLabel,
        agentId: t.agentId,
        workspaceId: t.workspaceId,
        workspaceName: t.workspaceName,
        projectName: t.projectName ?? null,
        botAgentId: t.botAgentId || null,
        taskTitle: sanitizeWorkerDisplayTitle(t.taskTitle, t.workspaceName, t.agentId),
        provider: t.provider,
        status: justStarted && t.lastStatus === "idle" ? "running" : t.lastStatus,
        updatedAt: new Date(t.startedAt).toISOString(),
      });
    }
  }

  const rank = (s: DispatchCardStatus) =>
    s === "needs_input" ? 3 : s === "running" ? 2 : 1;

  const sorted = [...merged.values()].sort((a, b) => {
    const diff = rank(b.status) - rank(a.status);
    if (diff !== 0) return diff;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });

  return {
    ...hub,
    dispatchedWorkers: sorted,
  };
}

export async function resolveProjectNameForWorker(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  settings: PersonalBotSettings,
  input: {
    hostId?: string | null;
    workspaceId?: string | null;
    cwd?: string | null;
    explicitProject?: string | null;
  },
): Promise<string | null> {
  const explicitTrimmed = input.explicitProject?.trim().replace(/^#+\s*/, "") ?? "";
  if (explicitTrimmed && normalizeProjectThreadKey(explicitTrimmed)) {
    return explicitTrimmed;
  }

  // Resolve opaque project IDs (e.g. `prj_66f17605c479dfd9`) or workspaceId against
  // online host metadata so threads always receive the human project displayName.
  if (input.workspaceId || explicitTrimmed) {
    try {
      const { hosts } = await bridge.listKnownHosts(paseo);
      const hostQuery = input.hostId?.trim().toLowerCase() ?? "";
      const candidates = hostQuery
        ? hosts.filter(
            (h) =>
              h.status === "online" &&
              (h.serverId.toLowerCase() === hostQuery ||
                h.label.toLowerCase() === hostQuery ||
                h.label.toLowerCase().includes(hostQuery)),
          )
        : hosts.filter((h) => h.status === "online");
      const targetHosts = candidates.length > 0 ? candidates : hosts.filter((h) => h.status === "online");

      for (const host of targetHosts) {
        const collected = await collectFromTargetHost(
          paseo,
          bridge,
          host,
          settings.staleWorkspaceHours,
        );
        if (!collected) continue;
        if (explicitTrimmed) {
          const matchedProj = collected.projects.find(
            (p) =>
              p.id === explicitTrimmed ||
              p.rootPath === explicitTrimmed ||
              p.displayName.toLowerCase() === explicitTrimmed.toLowerCase(),
          );
          if (matchedProj?.displayName && normalizeProjectThreadKey(matchedProj.displayName)) {
            return matchedProj.displayName.trim();
          }
          const wsByProj = collected.workspaces.find((w) => w.projectId === explicitTrimmed);
          if (wsByProj?.projectName && normalizeProjectThreadKey(wsByProj.projectName)) {
            return wsByProj.projectName.trim();
          }
        }
        if (input.workspaceId) {
          const ws = collected.workspaces.find((w) => w.id === input.workspaceId);
          if (ws?.projectName && normalizeProjectThreadKey(ws.projectName)) {
            return ws.projectName.trim();
          }
        }
      }
    } catch {
      // Fall back to cwd basename
    }
  }
  if (input.cwd) {
    const cleaned = input.cwd.replace(/[\\/]+$/, "");
    const base = path.basename(cleaned);
    if (normalizeProjectThreadKey(base)) {
      return base;
    }
  }
  return null;
}

export async function discoverRunningRemoteWorkers(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  settings: PersonalBotSettings,
): Promise<
  Array<{
    hostId: string;
    hostLabel: string;
    workspaceId: string;
    workspaceName: string;
    projectName?: string | null;
    agentId: string;
    botAgentId: string;
    taskTitle: string;
    provider: string;
    status: DispatchCardStatus;
    source?: "dispatched" | "external";
    lastUserMessageAt?: string | null;
  }>
> {
  const [{ hosts }, commanderAgents] = await Promise.all([
    bridge.listKnownHosts(paseo),
    listCommanderAgents(paseo),
  ]);
  const activeBotId =
    commanderAgents.find((a) => getCommanderThreadMeta(a).threadKind === "general")?.id ??
    commanderAgents[0]?.id;
  if (!activeBotId) return [];

  const threadByProjectKey = new Map<string, string>();
  for (const a of commanderAgents) {
    const key = getCommanderThreadMeta(a).projectKey;
    if (key && !threadByProjectKey.has(key)) {
      threadByProjectKey.set(key, a.id);
    }
  }
  const matchBotForProject = (projectName: string | null | undefined): string => {
    const pk = normalizeProjectThreadKey(projectName);
    return (pk ? threadByProjectKey.get(pk) : undefined) ?? activeBotId;
  };

  const remoteHosts = hosts.filter((h) => !h.isSelf && h.status === "online");
  if (remoteHosts.length === 0) return [];

  const collected = await Promise.all(
    remoteHosts.map((host) =>
      collectFromTargetHost(paseo, bridge, host, settings.staleWorkspaceHours),
    ),
  );

  const results: Array<{
    hostId: string;
    hostLabel: string;
    workspaceId: string;
    workspaceName: string;
    projectName?: string | null;
    agentId: string;
    botAgentId: string;
    taskTitle: string;
    provider: string;
    status: DispatchCardStatus;
    source?: "dispatched" | "external";
    lastUserMessageAt?: string | null;
  }> = [];

  const seen = new Set<string>();
  for (const item of collected) {
    if (!item) continue;
    // Any currently active Bot-initiated round is already explicitly tracked & persisted by
    // RemoteWorkerMonitor.track() with source="dispatched". Ambiently discovered running
    // sessions (including previously Bot-dispatched workers that the user later resumed
    // directly in their own tab) are therefore classified as source="external" so Personal Bot
    // stays quiet during direct back-and-forth chats and only interrupts on unexpected failures.
    for (const w of item.dispatchedWorkers) {
      if (w.status !== "running" && w.status !== "needs_input") continue;
      const key = `${w.hostId}:${w.agentId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        hostId: w.hostId,
        hostLabel: w.hostLabel,
        workspaceId: w.workspaceId,
        workspaceName: w.workspaceName,
        projectName: w.projectName ?? null,
        agentId: w.agentId,
        botAgentId: matchBotForProject(w.projectName),
        taskTitle: sanitizeWorkerDisplayTitle(w.taskTitle, w.workspaceName, w.agentId),
        provider: w.provider,
        status: w.status,
        source: "external",
        lastUserMessageAt: w.lastUserMessageAt ?? null,
      });
    }
    for (const ws of item.workspaces) {
      for (const ag of ws.agents ?? []) {
        if (ag.status !== "running" && ag.status !== "needs_input") continue;
        const key = `${ws.hostId}:${ag.agentId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          hostId: ws.hostId,
          hostLabel: ws.hostLabel,
          workspaceId: ws.id,
          workspaceName: ws.title,
          projectName: ws.projectName || null,
          agentId: ag.agentId,
          botAgentId: matchBotForProject(ws.projectName),
          taskTitle: sanitizeWorkerDisplayTitle(ag.title, ws.title, ag.agentId),
          provider: ag.provider,
          status: ag.status,
          source: "external",
          lastUserMessageAt: ag.lastUserMessageAt ?? null,
        });
      }
    }
  }
  return results;
}

export async function messageWorkerAcrossHosts(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  input: {
    hostQuery?: string;
    agentId: string;
    prompt: string;
    botAgentId?: string;
    force?: boolean;
    getUnseenDirectActivity?: (
      hostId: string,
      agentId: string,
    ) => { finishedAt: string; summary?: string } | null;
    onSent?: (hostId: string, agentId: string) => void;
    onRemoteMessaged?: (worker: {
      hostId: string;
      hostLabel: string;
      workspaceId?: string;
      workspaceName?: string;
      agentId: string;
      botAgentId: string;
      taskTitle?: string;
      riskLevel?: TaskRiskLevel;
      provider?: string;
      observedRunning?: boolean;
      baselineUpdatedAt?: string | null;
      baselineAssistantText?: string | null;
      baselineUserText?: string | null;
      dispatchedPrompt?: string | null;
    }) => void;
    onRemoteMessageFailed?: (hostId: string, agentId: string) => void;
    onLocalMessaged?: (worker: { hostId: string; agentId: string; botAgentId: string }) => void;
    onLocalMessageFailed?: (agentId: string) => void;
  },
): Promise<{
  ok: boolean;
  blocked?: "worker_busy" | "direct_user_activity";
  hostId?: string;
  hostLabel?: string;
  isSelf?: boolean;
  error?: string;
}> {
  const host = await bridge.resolveHost(paseo, input.hostQuery);
  if (!host || host.status !== "online") {
    return { ok: false, error: `Host "${input.hostQuery || "local"}" is offline or not found.` };
  }

  // Capture live pre-send state for both conflict guarding (preventing concurrent human+Bot
  // writes or stale follow-ups) and remote pre-prompt baseline tracking.
  let preDetail: Record<string, unknown> | null = null;
  if (!host.isSelf || !input.force) {
    preDetail = (await inspectWorkerAcrossHosts(paseo, bridge, {
      hostQuery: host.serverId,
      agentId: input.agentId,
      maxChars: 800,
      messageLimit: 4,
    }).catch(() => null)) as Record<string, unknown> | null;
  }

  // Pre-write conflict guard (inspired by Sailry revision-conflict & Orca human-priority):
  // 1) Block sending into a currently running / permission-waiting session unless force=true.
  // 2) Block sending into a session with uninspected direct user activity unless inspected first or force=true.
  if (!input.force) {
    const rawStatus = String(preDetail?.status ?? "");
    const pendingPermissions = Number(preDetail?.pendingPermissions ?? 0);
    const requiresAttention = Boolean(preDetail?.requiresAttention);
    const attentionReason = String(preDetail?.attentionReason ?? "");
    const recentMsgs = Array.isArray(preDetail?.recentMessages)
      ? (preDetail.recentMessages as Array<{ type?: string; text?: string }>)
      : [];
    const latestMsg = recentMsgs.length > 0 ? recentMsgs[recentMsgs.length - 1] : null;
    const latestPreview =
      latestMsg && typeof latestMsg.text === "string" && latestMsg.text.trim()
        ? `${latestMsg.type === "user_message" ? "User" : "Assistant"}: ${latestMsg.text.trim().slice(0, 260)}`
        : null;

    const isWaitingPermission =
      pendingPermissions > 0 || (requiresAttention && attentionReason === "permission");
    const isBusy = rawStatus === "running" || rawStatus === "initializing" || isWaitingPermission;

    if (isBusy) {
      return {
        ok: false,
        blocked: "worker_busy",
        hostId: host.serverId,
        hostLabel: host.label,
        isSelf: host.isSelf,
        error: [
          `Blocked pre-write collision: target session ${input.agentId} on ${host.label} is currently ${isWaitingPermission ? "waiting for permission" : rawStatus}.`,
          latestPreview ? `Latest message: ${latestPreview}` : null,
          `Do not send concurrent prompts while the session is active (the user may be chatting directly in it). Inspect or wait for it to settle, or re-call with force: true only if the user explicitly asked to interrupt/steer it.`,
        ]
          .filter(Boolean)
          .join(" "),
      };
    }

    const unseenDirect = input.getUnseenDirectActivity?.(host.serverId, input.agentId) ?? null;
    if (unseenDirect) {
      return {
        ok: false,
        blocked: "direct_user_activity",
        hostId: host.serverId,
        hostLabel: host.label,
        isSelf: host.isSelf,
        error: [
          `Blocked stale follow-up: the user chatted directly in session ${input.agentId} on ${host.label} at ${unseenDirect.finishedAt} after your last inspection.`,
          latestPreview
            ? `Latest message: ${latestPreview}`
            : unseenDirect.summary
              ? `Latest summary: ${unseenDirect.summary}`
              : null,
          `Call personal_bot_inspect_worker first to verify what the user already completed (and sync PROJECTS.md) before deciding whether to send this follow-up.`,
        ]
          .filter(Boolean)
          .join(" "),
      };
    }
  }

  const cleanPrompt = cleanWorkerPromptText(input.prompt) || input.prompt.trim();

  let markedLocalTurn = false;
  let markedRemoteTurn = false;
  try {
    if (host.transport === "self") {
      if (input.botAgentId && input.onLocalMessaged) {
        input.onLocalMessaged({
          hostId: host.serverId,
          agentId: input.agentId,
          botAgentId: input.botAgentId,
        });
        markedLocalTurn = true;
      }
      await paseo.agents.ref(input.agentId).send(cleanPrompt);
    } else {
      // Pre-register remote Bot-initiated round BEFORE send() so real-time client
      // ownership sync (syncSessionOwnershipRpc) never races ahead of workerMonitor.track().
      if (!host.isSelf && input.botAgentId && input.onRemoteMessaged) {
        const labels =
          preDetail?.labels && typeof preDetail.labels === "object"
            ? (preDetail.labels as Record<string, unknown>)
            : {};
        const recentMessages = Array.isArray(preDetail?.recentMessages)
          ? (preDetail.recentMessages as Array<{ type?: string; text?: string }>)
          : [];
        const baselineAssistantText =
          [...recentMessages]
            .reverse()
            .find(
              (m) =>
                m.type === "assistant_message" && typeof m.text === "string" && m.text.trim(),
            )
            ?.text?.trim() ?? null;
        const baselineUserText =
          [...recentMessages]
            .reverse()
            .find((m) => m.type === "user_message" && typeof m.text === "string" && m.text.trim())
            ?.text?.trim() ?? null;
        const baselineUpdatedAt =
          typeof preDetail?.updatedAt === "string" ? preDetail.updatedAt : null;
        const workspaceId =
          typeof preDetail?.workspaceId === "string" ? preDetail.workspaceId : undefined;
        const cwd = typeof preDetail?.cwd === "string" ? preDetail.cwd : "";
        const workspaceName = cwd ? path.basename(cwd) : workspaceId;
        const taskTitle =
          (typeof labels[BOT_TASK_TITLE_LABEL] === "string"
            ? labels[BOT_TASK_TITLE_LABEL]
            : typeof preDetail?.title === "string"
              ? preDetail.title
              : undefined) || undefined;
        const rawRisk = labels[BOT_RISK_LEVEL_LABEL];
        const riskLevel: TaskRiskLevel | undefined =
          rawRisk === "low" || rawRisk === "medium" || rawRisk === "high"
            ? rawRisk
            : undefined;
        const provider =
          typeof preDetail?.provider === "string" && preDetail.provider
            ? typeof preDetail?.model === "string" && preDetail.model
              ? `${preDetail.provider}/${preDetail.model}`
              : preDetail.provider
            : undefined;

        input.onRemoteMessaged({
          hostId: host.serverId,
          hostLabel: host.label,
          workspaceId,
          workspaceName,
          agentId: input.agentId,
          botAgentId: input.botAgentId,
          taskTitle,
          riskLevel,
          provider,
          observedRunning: false,
          baselineUpdatedAt,
          baselineAssistantText,
          baselineUserText,
          dispatchedPrompt: cleanPrompt,
        });
        markedRemoteTurn = true;
      }

      if (host.transport === "daemon") {
        const remoteApi = await paseo.hosts.client(host.serverId);
        await remoteApi.agents.ref(input.agentId).send(cleanPrompt);
      } else {
        await bridge.callClientBridge(host.serverId, "message-worker", {
          agentId: input.agentId,
          prompt: cleanPrompt,
        });
      }
    }

    input.onSent?.(host.serverId, input.agentId);

    return { ok: true, hostId: host.serverId, hostLabel: host.label, isSelf: host.isSelf };
  } catch (error) {
    if (markedLocalTurn) {
      input.onLocalMessageFailed?.(input.agentId);
    }
    if (markedRemoteTurn) {
      input.onRemoteMessageFailed?.(host.serverId, input.agentId);
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function approveWorkerAcrossHosts(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  input: {
    hostQuery?: string;
    agentId: string;
    allow: boolean;
    message?: string;
  },
): Promise<{
  approved: number;
  hostId: string;
  hostLabel: string;
  isSelf?: boolean;
  error?: string;
}> {
  const host = await bridge.resolveHost(paseo, input.hostQuery);
  if (!host) return { approved: 0, hostId: "", hostLabel: "", error: "Host not found" };

  const respondOnApi = async (api: PaseoApi) => {
    const handle = api.agents.ref(input.agentId);
    const snap = await handle.refresh();
    const pending = snap?.agent?.pendingPermissions ?? [];
    let responded = 0;
    let skippedQuestions = 0;
    for (const perm of pending) {
      if (isStructuredQuestionPermission(perm)) {
        skippedQuestions++;
        continue;
      }
      await handle.respondToPermission({
        requestId: perm.id,
        response: input.allow
          ? { behavior: "allow" }
          : {
              behavior: "deny",
              interrupt: false,
              message: input.message || "Denied by Vesper.",
            },
      });
      responded++;
    }
    return { approved: responded, skippedQuestions };
  };

  try {
    if (host.transport === "self") {
      const { approved, skippedQuestions } = await respondOnApi(paseo);
      return {
        approved,
        hostId: host.serverId,
        hostLabel: host.label,
        isSelf: true,
        ...(skippedQuestions > 0 && approved === 0
          ? {
              error:
                "Skipped structured ask_user_question prompt(s) — let the user answer directly in the interactive choice box.",
            }
          : {}),
      };
    }
    if (host.transport === "daemon") {
      const remoteApi = await paseo.hosts.client(host.serverId);
      const { approved, skippedQuestions } = await respondOnApi(remoteApi);
      return {
        approved,
        hostId: host.serverId,
        hostLabel: host.label,
        isSelf: false,
        ...(skippedQuestions > 0 && approved === 0
          ? {
              error:
                "Skipped structured ask_user_question prompt(s) — let the user answer directly in the interactive choice box.",
            }
          : {}),
      };
    }
    const res = await bridge.callClientBridge<{ approved: number; skippedQuestions?: number }>(
      host.serverId,
      "approve-worker",
      {
        agentId: input.agentId,
        allow: input.allow,
        message: input.message,
      },
    );
    return {
      approved: res.approved,
      hostId: host.serverId,
      hostLabel: host.label,
      isSelf: false,
      ...(res.skippedQuestions && res.skippedQuestions > 0 && res.approved === 0
        ? {
            error:
              "Skipped structured ask_user_question prompt(s) — let the user answer directly in the interactive choice box.",
          }
        : {}),
    };
  } catch (error) {
    return {
      approved: 0,
      hostId: host.serverId,
      hostLabel: host.label,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface ArchiveAgentGuardSnapshot {
  id?: string;
  workspaceId?: string | null;
  status?: string | null;
  archivedAt?: string | null;
  labels?: Record<string, string> | null;
  pendingPermissions?: readonly unknown[] | null;
  requiresAttention?: boolean | null;
  attentionReason?: string | null;
  backgroundWork?: { count?: number | null } | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
}

export function validateAgentArchiveSafety(
  agent: ArchiveAgentGuardSnapshot | null | undefined,
  options: { autonomous?: boolean; force?: boolean },
): { allowed: boolean; alreadyArchived?: boolean; error?: string } {
  if (!agent) return { allowed: true };
  if (
    agent.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER ||
    agent.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_HOUSEKEEPER
  ) {
    return {
      allowed: false,
      error: "Refusing to archive Vesper internal system session via archive_agent.",
    };
  }
  if (agent.archivedAt) {
    return { allowed: true, alreadyArchived: true };
  }
  const rawStatus = String(agent.status ?? "");
  const isActive =
    rawStatus === "running" ||
    rawStatus === "initializing" ||
    rawStatus === "waiting" ||
    (rawStatus !== "error" && (agent.backgroundWork?.count ?? 0) > 0);
  const needsPermission =
    (agent.pendingPermissions?.length ?? 0) > 0 ||
    (Boolean(agent.requiresAttention) && agent.attentionReason === "permission");

  if (options.autonomous || !options.force) {
    if (isActive) {
      return {
        allowed: false,
        error:
          "Agent is still running or waiting on background work; refusing to archive (pass force=true only if the user explicitly asked to stop & archive it).",
      };
    }
    if (needsPermission) {
      return {
        allowed: false,
        error:
          "Agent is waiting for user permission/input; refusing to archive without explicit user confirmation.",
      };
    }
  }

  if (options.autonomous) {
    if (!agent.labels?.[BOT_DISPATCHED_BY_LABEL]) {
      return {
        allowed: false,
        error:
          "Autonomous archiving is restricted to Vesper-dispatched worker sessions (never manually created or CLI-imported sessions).",
      };
    }
    if (
      rawStatus === "error" ||
      (Boolean(agent.requiresAttention) && agent.attentionReason === "error")
    ) {
      return {
        allowed: false,
        error:
          "Agent is in an error state; refusing to autonomously archive without user confirmation.",
      };
    }
  }

  return { allowed: true };
}

const inFlightEmptyWorkspaceArchives = new Map<
  string,
  Promise<{ archived: boolean; workspaceId?: string; archivedAt?: string; error?: string }>
>();

/**
 * Archives `workspaceId` when ALL of its subordinate non-background visible agents have been
 * archived (and no active/running background helper or Vesper commander agent remains).
 * Safe no-op for already-archived, archiving, background, or commander workspaces.
 */
export async function archiveWorkspaceIfEmpty(
  targetApi: Pick<PaseoApi, "agents" | "workspaces">,
  workspaceId: string | null | undefined,
  excludeAgentId?: string,
): Promise<{ archived: boolean; workspaceId?: string; archivedAt?: string; error?: string }> {
  if (!workspaceId) return { archived: false };
  const existing = inFlightEmptyWorkspaceArchives.get(workspaceId);
  if (existing) return existing;

  const task = (async (): Promise<{
    archived: boolean;
    workspaceId?: string;
    archivedAt?: string;
    error?: string;
  }> => {
    try {
      const [wsResult, agentResult] = await Promise.all([
        targetApi.workspaces.list(),
        targetApi.agents.list({ scope: "active", includeBackground: true } as Parameters<
          typeof targetApi.agents.list
        >[0]),
      ]);
      const ws = (wsResult.entries ?? []).find((w) => w.id === workspaceId);
      if (!ws || ws.background || ws.archivingAt) {
        return { archived: false };
      }
      const allAgents = (agentResult.entries ?? []).map((e) => e.agent);
      // Never auto-archive Vesper's own commander workspace.
      if (
        allAgents.some(
          (a) =>
            a.workspaceId === workspaceId &&
            !a.archivedAt &&
            (a.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER ||
              a.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_HOUSEKEEPER),
        )
      ) {
        return { archived: false };
      }
      const remainingInWs = allAgents.filter(
        (a) => a.workspaceId === workspaceId && !a.archivedAt && a.id !== excludeAgentId,
      );
      // Keep if any visible top-level agent remains.
      if (remainingInWs.some((a) => !a.background && !isDelegatedSubagent(a))) {
        return { archived: false };
      }
      // Keep if any remaining helper/subagent is still running, waiting, or awaiting permission.
      const anyStillActive = remainingInWs.some((a) => {
        const s = String(a.status ?? "");
        return (
          s === "running" ||
          s === "initializing" ||
          s === "waiting" ||
          (a.pendingPermissions?.length ?? 0) > 0 ||
          (s !== "error" && (a.backgroundWork?.count ?? 0) > 0)
        );
      });
      if (anyStillActive) {
        return { archived: false };
      }
      const res = await targetApi.workspaces.archive(workspaceId);
      if (res.error) {
        return { archived: false, workspaceId, error: res.error };
      }
      return {
        archived: true,
        workspaceId,
        archivedAt: res.archivedAt ?? undefined,
      };
    } catch (error) {
      return {
        archived: false,
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      inFlightEmptyWorkspaceArchives.delete(workspaceId);
    }
  })();

  inFlightEmptyWorkspaceArchives.set(workspaceId, task);
  return task;
}

export async function archiveAgentAcrossHosts(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  input: {
    hostQuery?: string;
    agentId: string;
    autonomous?: boolean;
    force?: boolean;
    archiveEmptyWorkspace?: boolean;
    checkAutonomousAllowed?: (
      hostId: string,
      agentId: string,
      snapshot?: ArchiveAgentGuardSnapshot | null,
    ) => string | null;
  },
): Promise<{
  ok: boolean;
  hostId?: string;
  hostLabel?: string;
  alreadyArchived?: boolean;
  workspaceArchived?: boolean;
  archivedWorkspaceId?: string;
  error?: string;
}> {
  const host = await bridge.resolveHost(paseo, input.hostQuery);
  if (!host || host.status !== "online") {
    return { ok: false, error: `Host "${input.hostQuery || "local"}" is offline or not found.` };
  }
  const autonomous = Boolean(input.autonomous);
  const force = autonomous ? false : Boolean(input.force);
  const cascadeEmptyWorkspace = input.archiveEmptyWorkspace !== false;

  const checkLiveAgent = async (
    targetApi: Pick<PaseoApi, "agents">,
  ): Promise<
    { ok: true; alreadyArchived?: boolean; workspaceId?: string | null } | { ok: false; error: string }
  > => {
    const refreshed = await targetApi.agents.ref(input.agentId).refresh().catch(() => null);
    const snap = refreshed?.agent as ArchiveAgentGuardSnapshot | undefined;
    const safety = validateAgentArchiveSafety(snap, { autonomous, force });
    if (!safety.allowed) {
      return { ok: false, error: safety.error ?? "Archive blocked by safety guard." };
    }
    if (safety.alreadyArchived) {
      return { ok: true, alreadyArchived: true, workspaceId: snap?.workspaceId ?? null };
    }
    if (autonomous && input.checkAutonomousAllowed) {
      const guardErr = input.checkAutonomousAllowed(host.serverId, input.agentId, snap ?? null);
      if (guardErr) return { ok: false, error: guardErr };
    }
    return { ok: true, workspaceId: snap?.workspaceId ?? null };
  };

  try {
    if (host.transport === "self") {
      const check = await checkLiveAgent(paseo);
      if (!check.ok) {
        return { ok: false, hostId: host.serverId, hostLabel: host.label, error: check.error };
      }
      if (!check.alreadyArchived) {
        await paseo.agents.ref(input.agentId).archive();
      }
      const wsCascade =
        cascadeEmptyWorkspace && check.workspaceId
          ? await archiveWorkspaceIfEmpty(paseo, check.workspaceId, input.agentId)
          : { archived: false };
      return {
        ok: true,
        hostId: host.serverId,
        hostLabel: host.label,
        ...(check.alreadyArchived ? { alreadyArchived: true } : {}),
        ...(wsCascade.archived
          ? { workspaceArchived: true, archivedWorkspaceId: wsCascade.workspaceId }
          : {}),
      };
    }
    if (host.transport === "daemon") {
      const remoteApi = await paseo.hosts.client(host.serverId);
      const check = await checkLiveAgent(remoteApi);
      if (!check.ok) {
        return { ok: false, hostId: host.serverId, hostLabel: host.label, error: check.error };
      }
      if (!check.alreadyArchived) {
        await remoteApi.agents.ref(input.agentId).archive();
      }
      const wsCascade =
        cascadeEmptyWorkspace && check.workspaceId
          ? await archiveWorkspaceIfEmpty(remoteApi, check.workspaceId, input.agentId)
          : { archived: false };
      return {
        ok: true,
        hostId: host.serverId,
        hostLabel: host.label,
        ...(check.alreadyArchived ? { alreadyArchived: true } : {}),
        ...(wsCascade.archived
          ? { workspaceArchived: true, archivedWorkspaceId: wsCascade.workspaceId }
          : {}),
      };
    }

    if (autonomous && input.checkAutonomousAllowed) {
      const preCheckErr = input.checkAutonomousAllowed(host.serverId, input.agentId, null);
      if (preCheckErr) {
        return { ok: false, hostId: host.serverId, hostLabel: host.label, error: preCheckErr };
      }
    }
    const bridgeRes = await bridge.callClientBridge<{
      archived?: boolean;
      alreadyArchived?: boolean;
      workspaceArchived?: boolean;
      archivedWorkspaceId?: string;
      error?: string;
    }>(
      host.serverId,
      "archive-agent",
      {
        agentId: input.agentId,
        autonomous,
        force,
        archiveEmptyWorkspace: cascadeEmptyWorkspace,
      },
      45_000,
    );
    if (bridgeRes?.error) {
      return {
        ok: false,
        hostId: host.serverId,
        hostLabel: host.label,
        error: bridgeRes.error,
      };
    }
    return {
      ok: true,
      hostId: host.serverId,
      hostLabel: host.label,
      ...(bridgeRes?.alreadyArchived ? { alreadyArchived: true } : {}),
      ...(bridgeRes?.workspaceArchived
        ? {
            workspaceArchived: true,
            archivedWorkspaceId: bridgeRes.archivedWorkspaceId,
          }
        : {}),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function archiveWorkspaceAcrossHosts(
  paseo: PaseoApi,
  bridge: MultiHostBridge,
  input: { hostQuery?: string; workspaceId: string },
): Promise<{ ok: boolean; hostId?: string; hostLabel?: string; archivedAt?: string; error?: string }> {
  const host = await bridge.resolveHost(paseo, input.hostQuery);
  if (!host || host.status !== "online") {
    return { ok: false, error: `Host "${input.hostQuery || "local"}" is offline or not found.` };
  }
  try {
    if (host.transport === "self") {
      // Never allow archiving Vesper's own commander workspace.
      const commanders = await listCommanderAgents(paseo).catch(() => []);
      if (commanders.some((c) => c.workspaceId === input.workspaceId)) {
        return {
          ok: false,
          hostId: host.serverId,
          hostLabel: host.label,
          error: "Refusing to archive Vesper's own commander workspace.",
        };
      }
      const res = await paseo.workspaces.archive(input.workspaceId);
      if (res.error) return { ok: false, error: res.error };
      return {
        ok: true,
        hostId: host.serverId,
        hostLabel: host.label,
        archivedAt: res.archivedAt ?? undefined,
      };
    }
    if (host.transport === "daemon") {
      const remoteApi = await paseo.hosts.client(host.serverId);
      const res = await remoteApi.workspaces.archive(input.workspaceId);
      if (res.error) return { ok: false, error: res.error };
      return {
        ok: true,
        hostId: host.serverId,
        hostLabel: host.label,
        archivedAt: res.archivedAt ?? undefined,
      };
    }
    const res = await bridge.callClientBridge<{ archivedAt?: string; error?: string }>(
      host.serverId,
      "archive-workspace",
      { workspaceId: input.workspaceId },
      90_000,
    );
    if (res?.error) return { ok: false, error: res.error };
    return { ok: true, hostId: host.serverId, hostLabel: host.label, archivedAt: res?.archivedAt };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
