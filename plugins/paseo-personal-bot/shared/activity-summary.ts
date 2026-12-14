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

export interface UserMessageImageRef {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  path: string;
}

export interface ParsedUserFileAttachment {
  name: string;
  path: string;
  sizeLabel?: string;
  mimeType?: string;
}

const ATTACHED_FILES_HEADER_RE =
  /(?:^|\r?\n\r?\n)---\r?\n\*\*Attached files \(saved on Vesper host\):\*\*\r?\n/;
const ATTACHED_FILE_LINE_RE =
  /^-\s+\[([^\]]+)\]\(file:\/\/([^)\r\n]+)\)(?:\s+\(([^,)\r\n]+)(?:,\s*([^)\r\n]+))?\))?\s*$/;
const AUTO_FILE_PLACEHOLDER_RE = /^\[Attached (?:file: [^\]]+|\d+ files)\]$/;

/**
 * Separates the `Attached files (saved on Vesper host):` trailer produced by
 * `buildFinalPromptWithAttachments` from the user's visible message text so chat
 * bubbles render sleek clickable file chips instead of raw markdown + inline dumps.
 */
export function extractAttachedFilesFromUserMessage(rawText: string): {
  body: string;
  files: ParsedUserFileAttachment[];
} {
  if (!rawText) return { body: "", files: [] };
  const match = ATTACHED_FILES_HEADER_RE.exec(rawText);
  if (!match) return { body: rawText, files: [] };

  const headerIdx = match.index;
  const trailer = rawText.slice(headerIdx + match[0].length);
  const lines = trailer.split(/\r?\n/);
  const files: ParsedUserFileAttachment[] = [];

  let activeFence: string | null = null;
  for (const line of lines) {
    if (activeFence !== null) {
      if (line.trim() === activeFence) {
        activeFence = null;
      }
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      activeFence = "```";
      continue;
    }
    if (trimmed.startsWith("~~~~")) {
      activeFence = "~~~~";
      continue;
    }
    const fileMatch = ATTACHED_FILE_LINE_RE.exec(trimmed);
    if (fileMatch) {
      const name = fileMatch[1]!.trim();
      const filePath = fileMatch[2]!.trim();
      const sizeLabel = fileMatch[3]?.trim() || undefined;
      const mimeType = fileMatch[4]?.trim() || undefined;
      if (name && filePath) {
        files.push({
          name,
          path: filePath,
          ...(sizeLabel ? { sizeLabel } : {}),
          ...(mimeType ? { mimeType } : {}),
        });
      }
    }
  }

  if (files.length === 0) {
    return { body: rawText, files: [] };
  }

  let cleanBody = rawText.slice(0, headerIdx).trimEnd();
  if (AUTO_FILE_PLACEHOLDER_RE.test(cleanBody.trim())) {
    cleanBody = "";
  }
  return { body: cleanBody, files };
}

export interface PersistedMessageImagesLike {
  agentId: string;
  messageId?: string;
  text: string;
  sentAtMs: number;
  images: readonly UserMessageImageRef[];
}

export type ChatFeedBlock =
  | {
      kind: "user";
      key: string;
      text: string;
      messageId?: string;
      images?: UserMessageImageRef[];
      timestampMs?: number;
    }
  | { kind: "assistant"; key: string; text: string; messageId?: string; timestampMs?: number }
  | { kind: "activity_group"; key: string; items: ActivityStepItem[]; sealed: boolean; timestampMs?: number }
  | { kind: "dispatch"; key: string; data: DispatchCardData; wakeKind?: "worker" | "sync"; timestampMs?: number };

export interface TimelineEntryLike {
  seqStart: number;
  timestamp?: string;
  item: Record<string, unknown>;
}

export interface ThreadFeedSourceMeta {
  agentId: string;
  title: string;
  threadKind: "general" | "project" | "custom";
  projectName?: string | null;
}

export type MergedChatFeedBlock = ChatFeedBlock & {
  sourceThread?: ThreadFeedSourceMeta;
};

function parseEntryTimestampMs(ts: string | undefined): number | undefined {
  if (!ts) return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Groups raw timeline entries in strict chronological order matching normal Paseo sessions:
 * - Consecutive reasoning + tool_call steps stay right where they occurred (before the reply)
 *   as one collapsible Paseo-native activity group.
 * - Redundant worker/sync auto-wake prompts immediately following DispatchCard(s) fold into
 *   those preceding slim worker rows so each automated event renders once instead of twice.
 */
export function buildChatFeedBlocks(
  entries: readonly TimelineEntryLike[],
): ChatFeedBlock[] {
  const blocks: ChatFeedBlock[] = [];
  let pendingActivity: ActivityStepItem[] = [];
  let pendingActivityKey = "";
  let pendingActivityTs: number | undefined;

  const flushPendingActivity = (sealed: boolean) => {
    if (pendingActivity.length === 0) return;
    blocks.push({
      kind: "activity_group",
      key: pendingActivityKey,
      items: pendingActivity,
      sealed,
      ...(pendingActivityTs !== undefined ? { timestampMs: pendingActivityTs } : {}),
    });
    pendingActivity = [];
    pendingActivityKey = "";
    pendingActivityTs = undefined;
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const item = entry.item;
    const type = typeof item.type === "string" ? item.type : "";
    const entryTs = parseEntryTimestampMs(entry.timestamp);

    if (type === "reasoning") {
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (text) {
        if (!pendingActivityKey) {
          pendingActivityKey = `ag-${entry.seqStart}`;
          pendingActivityTs = entryTs;
        }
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
      if (!pendingActivityKey) {
        pendingActivityKey = `ag-${entry.seqStart}`;
        pendingActivityTs = entryTs;
      }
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

    flushPendingActivity(true);

    if (type === "user_message") {
      const text = typeof item.text === "string" ? item.text : "";
      if (!text.trim()) continue;
      const wake = parseSystemWakeBanner(text);
      if (
        shouldFoldSystemWakeIntoDispatch(wake) &&
        blocks.length > 0 &&
        blocks[blocks.length - 1]!.kind === "dispatch"
      ) {
        for (let j = blocks.length - 1; j >= 0; j--) {
          const prev = blocks[j]!;
          if (prev.kind !== "dispatch") break;
          if (!prev.wakeKind) prev.wakeKind = wake.kind;
        }
        continue;
      }
      const rawImages = Array.isArray(item.images) ? item.images : [];
      const images: UserMessageImageRef[] = [];
      for (const img of rawImages) {
        if (!img || typeof img !== "object") continue;
        const r = img as Record<string, unknown>;
        if (typeof r.path === "string" && r.path.trim()) {
          images.push({
            id: typeof r.id === "string" ? r.id : String(images.length),
            fileName: typeof r.fileName === "string" ? r.fileName : "image",
            mimeType: typeof r.mimeType === "string" ? r.mimeType : "image/png",
            size: typeof r.size === "number" ? r.size : 0,
            path: r.path,
          });
        }
      }
      const msgId =
        typeof item.messageId === "string" && item.messageId.trim()
          ? item.messageId.trim()
          : typeof item.clientMessageId === "string" && item.clientMessageId.trim()
            ? item.clientMessageId.trim()
            : undefined;
      blocks.push({
        kind: "user",
        key: `u-${entry.seqStart}`,
        text,
        ...(msgId ? { messageId: msgId } : {}),
        ...(images.length > 0 ? { images } : {}),
        ...(entryTs !== undefined ? { timestampMs: entryTs } : {}),
      });
      continue;
    }

    if (type === "assistant_message") {
      const text = typeof item.text === "string" ? item.text : "";
      const msgId =
        typeof item.messageId === "string" && item.messageId.trim()
          ? item.messageId.trim()
          : undefined;
      if (msgId && text.length > 0) {
        // Re-join streaming assistant replies that were physically split into multiple
        // timeline rows when an asynchronous plugin DispatchCard was appended mid-stream.
        let matchIdx = -1;
        for (let j = blocks.length - 1; j >= 0; j--) {
          const prev = blocks[j]!;
          if (prev.kind === "dispatch") continue;
          if (prev.kind === "assistant" && prev.messageId === msgId) {
            matchIdx = j;
          }
          break;
        }
        if (matchIdx >= 0) {
          const target = blocks[matchIdx]!;
          if (target.kind === "assistant") {
            target.text = `${target.text}${text}`;
          }
          continue;
        }
      }
      if (text.trim()) {
        blocks.push({
          kind: "assistant",
          key: `a-${entry.seqStart}`,
          text,
          ...(msgId ? { messageId: msgId } : {}),
          ...(entryTs !== undefined ? { timestampMs: entryTs } : {}),
        });
      }
      continue;
    }

    if (type === "plugin" && item.kind === PERSONAL_BOT_CARD_KIND) {
      const parsed = DispatchCardDataSchema.safeParse(item.data ?? null);
      if (parsed.success) {
        blocks.push({
          kind: "dispatch",
          key: `p-${entry.seqStart}`,
          data: parsed.data,
          ...(entryTs !== undefined ? { timestampMs: entryTs } : {}),
        });
      }
    }
  }

  flushPendingActivity(false);
  return blocks;
}

/**
 * Merges multiple commander thread timelines into one chronological Unified Inbox feed
 * while keeping each thread's internal turn sequence intact and tagging every block
 * with its originating thread metadata.
 */
export function mergeThreadFeedBlocks(
  sources: ReadonlyArray<{
    thread: ThreadFeedSourceMeta;
    entries: readonly TimelineEntryLike[];
  }>,
): MergedChatFeedBlock[] {
  const collected: Array<{
    block: MergedChatFeedBlock;
    sortTs: number;
    threadIdx: number;
    blockIdx: number;
  }> = [];

  for (let threadIdx = 0; threadIdx < sources.length; threadIdx++) {
    const src = sources[threadIdx]!;
    const rawBlocks = buildChatFeedBlocks(src.entries);
    let lastTs = 0;
    for (let blockIdx = 0; blockIdx < rawBlocks.length; blockIdx++) {
      const b = rawBlocks[blockIdx]!;
      const sortTs =
        typeof b.timestampMs === "number" && Number.isFinite(b.timestampMs)
          ? Math.max(lastTs, b.timestampMs)
          : lastTs;
      lastTs = sortTs;
      collected.push({
        block: {
          ...b,
          key: `${src.thread.agentId}:${b.key}`,
          sourceThread: src.thread,
        },
        sortTs,
        threadIdx,
        blockIdx,
      });
    }
  }

  collected.sort((a, b) => {
    if (a.sortTs !== b.sortTs) return a.sortTs - b.sortTs;
    if (a.threadIdx !== b.threadIdx) return a.threadIdx - b.threadIdx;
    return a.blockIdx - b.blockIdx;
  });

  return collected.map((item) => item.block);
}

/**
 * Resolves images for a `user_message` block across both Paseo-native `item.images` and
 * Vesper's persisted `message-images.json` manifest (needed because Paseo's Pi provider
 * forwards inline base64 images to the model without attaching `item.images` to the
 * persisted timeline entry).
 */
export function resolveUserBlockImages(
  block: {
    text: string;
    messageId?: string;
    images?: readonly UserMessageImageRef[];
    timestampMs?: number;
  },
  ownerAgentId: string | null | undefined,
  manifest: readonly PersistedMessageImagesLike[] | undefined,
): readonly UserMessageImageRef[] | undefined {
  if (block.images && block.images.length > 0) return block.images;
  if (!manifest || manifest.length === 0) return undefined;

  if (block.messageId) {
    for (let i = manifest.length - 1; i >= 0; i--) {
      const entry = manifest[i]!;
      if (entry.messageId && entry.messageId === block.messageId && entry.images.length > 0) {
        return entry.images;
      }
    }
  }

  const trimmed = block.text.trim();
  if (!trimmed) return undefined;
  const targetTs =
    typeof block.timestampMs === "number" && Number.isFinite(block.timestampMs)
      ? block.timestampMs
      : null;

  let best: PersistedMessageImagesLike | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (let i = manifest.length - 1; i >= 0; i--) {
    const entry = manifest[i]!;
    if (ownerAgentId && entry.agentId !== ownerAgentId) continue;
    if (entry.images.length === 0) continue;
    if (entry.text.trim() !== trimmed) continue;
    if (targetTs !== null) {
      const delta = Math.abs(targetTs - entry.sentAtMs);
      if (delta <= 120_000 && delta < bestDelta) {
        best = entry;
        bestDelta = delta;
      }
    } else {
      best = entry;
      break;
    }
  }
  return best?.images;
}
