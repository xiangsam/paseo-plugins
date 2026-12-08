/**
 * Pure Paseo-native timeline activity grouping & summarization helpers.
 * Mirrors Paseo's native session UX:
 * - While active: borderless reasoning + borderless tool rows with inline previews
 * - Once sealed/completed: collapses reasoning + tool calls into one borderless
 *   summary row ("Edited 1 file, ran 1 command, and used 1 other tool").
 */

import {
  type DispatchCardData,
  DispatchCardDataSchema,
  PERSONAL_BOT_CARD_KIND,
} from "./contracts";
import {
  type ParsedSystemWakeBanner,
  parseSystemWakeBanner,
  shouldFoldSystemWakeIntoDispatch,
} from "./markdown-parser";

export interface ActivityToolCallItem {
  kind: "tool_call";
  key: string;
  name: string;
  status: string;
  detail?: unknown;
  error?: unknown;
}

export interface ActivityReasoningItem {
  kind: "reasoning";
  key: string;
  text: string;
}

export type ActivityStepItem = ActivityReasoningItem | ActivityToolCallItem;

export interface ActivitySummaryCounts {
  thoughtCount: number;
  editedFileCount: number;
  commandCount: number;
  readFileCount: number;
  searchCount: number;
  otherToolCount: number;
  totalToolCount: number;
  hasRunning: boolean;
  hasError: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function normalizeToolName(raw: string): string {
  if (raw.startsWith("mcp__")) {
    const parts = raw.split("__");
    return parts[parts.length - 1] || raw;
  }
  return raw;
}

function isSearchToolName(lower: string): boolean {
  return (
    lower === "search" ||
    lower === "grep" ||
    lower === "glob" ||
    lower === "find" ||
    lower === "web_search" ||
    lower === "search_web" ||
    lower === "ripgrep"
  );
}

export function summarizeActivitySteps(
  items: readonly ActivityStepItem[],
): ActivitySummaryCounts {
  let thoughtCount = 0;
  const editedFiles = new Set<string>();
  let anonymousEditCount = 0;
  let commandCount = 0;
  const readFiles = new Set<string>();
  let anonymousReadCount = 0;
  let searchCount = 0;
  let otherToolCount = 0;
  let totalToolCount = 0;
  let hasRunning = false;
  let hasError = false;

  for (const item of items) {
    if (item.kind === "reasoning") {
      thoughtCount += 1;
      continue;
    }

    totalToolCount += 1;
    if (item.status === "running") hasRunning = true;
    if (item.status === "failed" || item.status === "canceled") hasError = true;

    const detail = asRecord(item.detail);
    const detailType = nonEmptyString(detail?.type).toLowerCase();
    const lowerName = normalizeToolName(item.name).trim().toLowerCase();

    if (
      detailType === "edit" ||
      detailType === "write" ||
      lowerName === "edit" ||
      lowerName === "write" ||
      lowerName === "edit_file" ||
      lowerName === "write_file"
    ) {
      const fp = nonEmptyString(detail?.filePath);
      if (fp) editedFiles.add(fp);
      else anonymousEditCount += 1;
      continue;
    }

    if (
      detailType === "shell" ||
      lowerName === "bash" ||
      lowerName === "shell" ||
      lowerName === "run_command"
    ) {
      commandCount += 1;
      continue;
    }

    if (detailType === "read" || lowerName === "read" || lowerName === "read_file") {
      const fp = nonEmptyString(detail?.filePath);
      if (fp) readFiles.add(fp);
      else anonymousReadCount += 1;
      continue;
    }

    if (detailType === "search" || isSearchToolName(lowerName)) {
      searchCount += 1;
      continue;
    }

    otherToolCount += 1;
  }

  return {
    thoughtCount,
    editedFileCount: editedFiles.size + anonymousEditCount,
    commandCount,
    readFileCount: readFiles.size + anonymousReadCount,
    searchCount,
    otherToolCount,
    totalToolCount,
    hasRunning,
    hasError,
  };
}

export function formatActivitySummaryLabel(
  summary: ActivitySummaryCounts,
  locale: "zh" | "en",
): string {
  const parts: string[] = [];
  const hasNamedBucket =
    summary.editedFileCount > 0 ||
    summary.commandCount > 0 ||
    summary.readFileCount > 0 ||
    summary.searchCount > 0;

  if (locale === "zh") {
    if (summary.editedFileCount > 0) parts.push(`编辑了 ${summary.editedFileCount} 个文件`);
    if (summary.commandCount > 0) parts.push(`运行了 ${summary.commandCount} 个命令`);
    if (summary.readFileCount > 0) parts.push(`读取了 ${summary.readFileCount} 个文件`);
    if (summary.searchCount > 0) parts.push(`搜索了 ${summary.searchCount} 次`);
    if (summary.otherToolCount > 0) {
      parts.push(
        hasNamedBucket
          ? `使用了 ${summary.otherToolCount} 个其他工具`
          : `使用了 ${summary.otherToolCount} 个工具`,
      );
    }
    if (parts.length === 0) return "思考过程";
    if (parts.length === 1) return parts[0]!;
    if (parts.length === 2) return `${parts[0]}，并${parts[1]}`;
    return `${parts.slice(0, -1).join("，")}，并${parts[parts.length - 1]}`;
  }

  if (summary.editedFileCount > 0) {
    parts.push(
      summary.editedFileCount === 1
        ? "edited 1 file"
        : `edited ${summary.editedFileCount} files`,
    );
  }
  if (summary.commandCount > 0) {
    parts.push(
      summary.commandCount === 1
        ? "ran 1 command"
        : `ran ${summary.commandCount} commands`,
    );
  }
  if (summary.readFileCount > 0) {
    parts.push(
      summary.readFileCount === 1
        ? "read 1 file"
        : `read ${summary.readFileCount} files`,
    );
  }
  if (summary.searchCount > 0) {
    parts.push(
      summary.searchCount === 1
        ? "searched 1 time"
        : `searched ${summary.searchCount} times`,
    );
  }
  if (summary.otherToolCount > 0) {
    if (hasNamedBucket) {
      parts.push(
        summary.otherToolCount === 1
          ? "used 1 other tool"
          : `used ${summary.otherToolCount} other tools`,
      );
    } else {
      parts.push(
        summary.otherToolCount === 1
          ? "used 1 tool"
          : `used ${summary.otherToolCount} tools`,
      );
    }
  }
  if (parts.length === 0) return "Thought";
  let joined = parts[0]!;
  if (parts.length === 2) joined = `${parts[0]} and ${parts[1]}`;
  else if (parts.length > 2) joined = `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

function collapseOneLine(raw: string, maxLen = 140): string {
  const one = raw.replace(/\s+/g, " ").trim();
  if (one.length <= maxLen) return one;
  return `${one.slice(0, maxLen - 1)}…`;
}

/**
 * Extracts a clean single-line argument preview for a native borderless tool row
 * (e.g. filePath for Edit/Read, command for Shell, task/message summary for MCP tools).
 */
export function extractToolInlinePreview(_rawName: string, detail: unknown): string {
  const rec = asRecord(detail);
  if (!rec) return "";
  const type = nonEmptyString(rec.type).toLowerCase();

  if (type === "shell") return collapseOneLine(nonEmptyString(rec.command));
  if (type === "edit" || type === "write" || type === "read") {
    return collapseOneLine(nonEmptyString(rec.filePath));
  }
  if (type === "search") return collapseOneLine(nonEmptyString(rec.query));
  if (type === "fetch") return collapseOneLine(nonEmptyString(rec.url));
  if (type === "plain_text") return collapseOneLine(nonEmptyString(rec.text));
  if (type === "sub_agent") return collapseOneLine(nonEmptyString(rec.description));
  if (type === "worktree_setup") return collapseOneLine(nonEmptyString(rec.branchName));

  // Unknown / MCP tool detail: inspect input for concise human-readable field
  const input = asRecord(rec.input);
  if (input) {
    for (const key of [
      "toolSummary",
      "taskTitle",
      "filePath",
      "path",
      "command",
      "query",
      "workspaceName",
      "projectName",
      "message",
      "prompt",
      "workerAgentId",
      "agentId",
      "url",
    ]) {
      const val = nonEmptyString(input[key]);
      if (val) return collapseOneLine(val);
    }
  }
  return "";
}

/**
 * Extracts selectable detail text when the user taps a tool row to inspect it.
 */
export function extractToolDetailText(detail: unknown, error: unknown): string {
  const sections: string[] = [];
  if (error !== null && error !== undefined) {
    const errText =
      typeof error === "string" ? error.trim() : JSON.stringify(error, null, 2);
    if (errText) sections.push(errText);
  }
  const rec = asRecord(detail);
  if (rec) {
    const type = nonEmptyString(rec.type).toLowerCase();
    if (type === "shell") {
      const cmd = nonEmptyString(rec.command);
      if (cmd) sections.push(`$ ${cmd}`);
      const out = nonEmptyString(rec.output);
      if (out) sections.push(out.slice(0, 1200));
    } else if (type === "edit" || type === "write" || type === "read") {
      const fp = nonEmptyString(rec.filePath);
      if (fp) sections.push(fp);
      const diff = nonEmptyString(rec.unifiedDiff);
      if (diff) sections.push(diff.slice(0, 1200));
    } else if (type === "search") {
      const q = nonEmptyString(rec.query);
      if (q) sections.push(q);
      const content = nonEmptyString(rec.content);
      if (content) sections.push(content.slice(0, 1200));
    } else if (type === "fetch") {
      const url = nonEmptyString(rec.url);
      if (url) sections.push(url);
      const res = nonEmptyString(rec.result);
      if (res) sections.push(res.slice(0, 1000));
    } else if (type === "plain_text") {
      const txt = nonEmptyString(rec.text);
      if (txt) sections.push(txt.slice(0, 1200));
    } else if (type === "unknown") {
      if (rec.input !== undefined && rec.input !== null) {
        const inp =
          typeof rec.input === "string" ? rec.input : JSON.stringify(rec.input, null, 2);
        if (inp && inp !== "{}") sections.push(inp.slice(0, 1000));
      }
      if (rec.output !== undefined && rec.output !== null) {
        const out =
          typeof rec.output === "string" ? rec.output : JSON.stringify(rec.output, null, 2);
        if (out) sections.push(out.slice(0, 1000));
      }
    }
  }
  return sections.join("\n\n").trim();
}

export type ChatFeedBlock =
  | { kind: "user"; key: string; text: string }
  | { kind: "assistant"; key: string; text: string; activity?: ActivityStepItem[] }
  | { kind: "activity_group"; key: string; items: ActivityStepItem[]; sealed: boolean }
  | { kind: "dispatch"; key: string; data: DispatchCardData }
  | {
      kind: "briefing";
      key: string;
      sources: DispatchCardData[];
      wakeBanner: ParsedSystemWakeBanner;
      activity: ActivityStepItem[];
      activitySealed: boolean;
      assistantText: string;
    };

export interface TimelineEntryLike {
  seqStart: number;
  item: Record<string, unknown>;
}

/**
 * Groups raw timeline entries into a calm Chief-of-Staff feed:
 * - User Q&A turns attach their completed tool/thinking steps directly onto the
 *   assistant reply (so they stay tucked in the reply's quiet hover footer).
 * - Automated wakes (Worker Auto-Report, Session Sync, Heartbeat, Routine) fold
 *   preceding DispatchCard(s) + wake prompt + tool steps + Bot's Elevator Brief
 *   into ONE unified BriefingCard where Bot's conclusion is the visual star.
 */
export function buildChatFeedBlocks(
  entries: readonly TimelineEntryLike[],
): ChatFeedBlock[] {
  const blocks: ChatFeedBlock[] = [];
  let pendingActivity: ActivityStepItem[] = [];
  let pendingActivityKey = "";
  let activeBriefing: Extract<ChatFeedBlock, { kind: "briefing" }> | null = null;

  const flushPendingActivity = (sealed: boolean) => {
    if (pendingActivity.length === 0) return;
    if (activeBriefing) {
      activeBriefing.activity.push(...pendingActivity);
      if (sealed) activeBriefing.activitySealed = true;
    } else {
      blocks.push({
        kind: "activity_group",
        key: pendingActivityKey,
        items: pendingActivity,
        sealed,
      });
    }
    pendingActivity = [];
    pendingActivityKey = "";
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const item = entry.item;
    const type = typeof item.type === "string" ? item.type : "";

    if (type === "reasoning") {
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (text) {
        if (!pendingActivityKey) pendingActivityKey = `ag-${entry.seqStart}`;
        pendingActivity.push({
          kind: "reasoning",
          key: `r-${entry.seqStart}-${i}`,
          text,
        });
      }
      continue;
    }

    if (type === "tool_call") {
      const name = typeof item.name === "string" ? item.name : "tool";
      const status = typeof item.status === "string" ? item.status : "completed";
      if (!pendingActivityKey) pendingActivityKey = `ag-${entry.seqStart}`;
      pendingActivity.push({
        kind: "tool_call",
        key: `tc-${entry.seqStart}-${i}`,
        name,
        status,
        detail: item.detail,
        error: item.error,
      });
      continue;
    }

    if (type === "user_message") {
      const text = typeof item.text === "string" ? item.text : "";
      if (!text.trim()) continue;
      flushPendingActivity(true);
      if (activeBriefing) {
        activeBriefing.activitySealed = true;
        activeBriefing = null;
      }

      const wake = parseSystemWakeBanner(text);
      if (wake) {
        const sources: DispatchCardData[] = [];
        if (shouldFoldSystemWakeIntoDispatch(wake)) {
          while (blocks.length > 0 && blocks[blocks.length - 1]!.kind === "dispatch") {
            const popped = blocks.pop() as Extract<ChatFeedBlock, { kind: "dispatch" }>;
            sources.unshift(popped.data);
          }
        }
        const briefing: Extract<ChatFeedBlock, { kind: "briefing" }> = {
          kind: "briefing",
          key: `b-${entry.seqStart}`,
          sources,
          wakeBanner: wake,
          activity: [],
          activitySealed: false,
          assistantText: "",
        };
        blocks.push(briefing);
        activeBriefing = briefing;
      } else {
        blocks.push({ kind: "user", key: `u-${entry.seqStart}`, text });
      }
      continue;
    }

    if (type === "assistant_message") {
      const text = typeof item.text === "string" ? item.text : "";
      if (!text.trim()) continue;
      if (activeBriefing) {
        if (pendingActivity.length > 0) {
          activeBriefing.activity.push(...pendingActivity);
          pendingActivity = [];
          pendingActivityKey = "";
        }
        activeBriefing.activitySealed = true;
        activeBriefing.assistantText = activeBriefing.assistantText
          ? `${activeBriefing.assistantText}\n\n${text}`
          : text;
      } else {
        const attached = pendingActivity.length > 0 ? pendingActivity : undefined;
        pendingActivity = [];
        pendingActivityKey = "";
        blocks.push({
          kind: "assistant",
          key: `a-${entry.seqStart}`,
          text,
          activity: attached,
        });
      }
      continue;
    }

    if (type === "plugin" && item.kind === PERSONAL_BOT_CARD_KIND) {
      flushPendingActivity(true);
      if (activeBriefing) {
        activeBriefing.activitySealed = true;
        activeBriefing = null;
      }
      const parsed = DispatchCardDataSchema.safeParse(item.data ?? null);
      if (parsed.success) {
        blocks.push({
          kind: "dispatch",
          key: `p-${entry.seqStart}`,
          data: parsed.data,
        });
      }
    }
  }

  flushPendingActivity(false);
  if (activeBriefing && activeBriefing.assistantText && pendingActivity.length === 0) {
    activeBriefing.activitySealed = true;
  }
  return blocks;
}
