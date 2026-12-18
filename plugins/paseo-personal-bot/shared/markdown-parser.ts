export interface MarkdownListItem {
  depth: number;
  ordered: boolean;
  marker: string;
  text: string;
}

export type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "code"; lang: string; content: string }
  | { type: "hr" }
  | { type: "quote"; lines: string[] }
  | { type: "list"; items: MarkdownListItem[] }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "paragraph"; text: string };

export type MarkdownInlineNode =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; children: MarkdownInlineNode[] }
  | { type: "italic"; children: MarkdownInlineNode[] }
  | { type: "strike"; children: MarkdownInlineNode[] }
  | { type: "link"; url: string; isFile: boolean; children: MarkdownInlineNode[] };

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(line.trim());
}

function measureIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 2;
    else break;
  }
  return width;
}

const LIST_ITEM_RE = /^([ \t]*)(?:([-*+])|(\d+)\.)\s+(.*)$/;

export function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = trimmed.match(/^(`{3,}|~{3,})\s*([\w.+-]*)/);
    if (fence) {
      const marker = fence[1]!;
      const lang = fence[2] ?? "";
      const buf: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith(marker)) {
        buf.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", lang, content: buf.join("\n") });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // Heading (# through ######)
    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1]!.length, text: heading[2]! });
      i++;
      continue;
    }

    // Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").trim().includes("|")) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const qLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        qLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ type: "quote", lines: qLines });
      continue;
    }

    // Nested / mixed unordered & ordered lists
    if (LIST_ITEM_RE.test(line)) {
      const items: MarkdownListItem[] = [];
      const indentStack: number[] = [];

      while (i < lines.length) {
        const curLine = lines[i] ?? "";
        const m = curLine.match(LIST_ITEM_RE);
        if (m) {
          const indent = measureIndent(m[1] ?? "");
          while (indentStack.length > 0 && indent < indentStack[indentStack.length - 1]!) {
            indentStack.pop();
          }
          if (indentStack.length === 0 || indent > indentStack[indentStack.length - 1]!) {
            indentStack.push(indent);
          }
          const depth = Math.min(3, Math.max(0, indentStack.length - 1));
          const ordered = Boolean(m[3]);
          const marker = ordered ? `${m[3]}.` : "•";
          items.push({
            depth,
            ordered,
            marker,
            text: (m[4] ?? "").trim(),
          });
          i++;
          continue;
        }

        // Handle indented continuation line belonging to previous list item
        const curTrimmed = curLine.trim();
        if (
          curTrimmed &&
          items.length > 0 &&
          measureIndent(curLine) >= 2 &&
          !/^(`{3,}|~{3,})/.test(curTrimmed) &&
          !/^#{1,6}\s+/.test(curTrimmed) &&
          !/^(-{3,}|\*{3,}|_{3,})$/.test(curTrimmed) &&
          !curTrimmed.startsWith(">") &&
          !(curTrimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? ""))
        ) {
          items[items.length - 1]!.text += ` ${curTrimmed}`;
          i++;
          continue;
        }

        break;
      }

      blocks.push({ type: "list", items });
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const pLines: string[] = [];
    while (i < lines.length) {
      const curLine = lines[i] ?? "";
      const cur = curLine.trim();
      if (
        !cur ||
        /^(`{3,}|~{3,})/.test(cur) ||
        /^#{1,6}\s+/.test(cur) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(cur) ||
        cur.startsWith(">") ||
        LIST_ITEM_RE.test(curLine) ||
        (cur.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? ""))
      ) {
        break;
      }
      pLines.push(curLine);
      i++;
    }
    blocks.push({ type: "paragraph", text: pLines.join("\n") });
  }

  return blocks;
}

const INLINE_PATTERN =
  /(`[^`\n]+`|\[[^\]\n]+\]\((?:https?:\/\/|file:\/\/|mailto:|paseo:\/\/)[^)\s]+\)|\*\*(?:[^*\n]|\*(?!\*))+\*\*|__(?:[^_\n]|_(?!_))+__|~~[^~\n]+~~|\*[^*\n]+\*)/g;

const LINK_TOKEN_RE =
  /^\[([^\]\n]+)\]\(((?:https?:\/\/|file:\/\/|mailto:|paseo:\/\/)[^)\s]+)\)$/;

export function parseMarkdownInline(text: string, depth = 0): MarkdownInlineNode[] {
  if (!text) return [];
  if (depth >= 4) return [{ type: "text", text }];

  const nodes: MarkdownInlineNode[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(INLINE_PATTERN)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push({ type: "text", text: text.slice(lastIndex, start) });
    }
    const token = match[0]!;

    if (token.startsWith("`") && token.endsWith("`") && token.length >= 2) {
      nodes.push({ type: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("[")) {
      const linkMatch = token.match(LINK_TOKEN_RE);
      if (linkMatch) {
        const label = linkMatch[1]!;
        const url = linkMatch[2]!;
        nodes.push({
          type: "link",
          url,
          isFile: url.startsWith("file://"),
          children: parseMarkdownInline(label, depth + 1),
        });
      } else {
        nodes.push({ type: "text", text: token });
      }
    } else if (
      ((token.startsWith("**") && token.endsWith("**")) ||
        (token.startsWith("__") && token.endsWith("__"))) &&
      token.length > 4
    ) {
      nodes.push({
        type: "bold",
        children: parseMarkdownInline(token.slice(2, -2), depth + 1),
      });
    } else if (token.startsWith("~~") && token.endsWith("~~") && token.length > 4) {
      nodes.push({
        type: "strike",
        children: parseMarkdownInline(token.slice(2, -2), depth + 1),
      });
    } else if (token.startsWith("*") && token.endsWith("*") && token.length > 2) {
      nodes.push({
        type: "italic",
        children: parseMarkdownInline(token.slice(1, -1), depth + 1),
      });
    } else {
      nodes.push({ type: "text", text: token });
    }

    lastIndex = start + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push({ type: "text", text: text.slice(lastIndex) });
  }

  return nodes;
}

export function fileUrlToDisplayPath(url: string): string {
  const withoutScheme = url.replace(/^file:\/\//, "");
  try {
    return decodeURIComponent(withoutScheme);
  } catch {
    return withoutScheme;
  }
}

export interface ParsedFileUrlTarget {
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

export function parseFileUrlTarget(url: string): ParsedFileUrlTarget {
  const decoded = fileUrlToDisplayPath(url);
  // Handle #L10 or #L10-L25
  const hashMatch = /^(.*?)#L(\d+)(?:-L?(\d+))?$/i.exec(decoded);
  if (hashMatch) {
    const lineStart = Number.parseInt(hashMatch[2]!, 10);
    const lineEnd = hashMatch[3] ? Number.parseInt(hashMatch[3], 10) : undefined;
    return {
      path: hashMatch[1]!,
      ...(Number.isFinite(lineStart) ? { lineStart } : {}),
      ...(lineEnd !== undefined && Number.isFinite(lineEnd) ? { lineEnd } : {}),
    };
  }
  // Handle :10 or :10:5
  const colonMatch = /^(.*?):(\d+)(?::\d+)?$/.exec(decoded);
  if (colonMatch) {
    const lineStart = Number.parseInt(colonMatch[2]!, 10);
    return {
      path: colonMatch[1]!,
      ...(Number.isFinite(lineStart) ? { lineStart } : {}),
    };
  }
  return { path: decoded.split("#")[0] ?? decoded };
}

export type PaseoDeepLinkTarget =
  | { kind: "agent"; hostId?: string; agentId: string }
  | { kind: "workspace"; hostId?: string; workspaceId: string };

export function parsePaseoDeepLink(url: string): PaseoDeepLinkTarget | null {
  if (!url.startsWith("paseo://")) return null;
  const rest = url.slice("paseo://".length).replace(/^\/+|\/+$/g, "");
  const parts = rest.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const kind = parts[0]?.toLowerCase();
  if (kind === "agent") {
    if (parts.length >= 3) {
      return { kind: "agent", hostId: decodeURIComponent(parts[1]!), agentId: decodeURIComponent(parts[2]!) };
    }
    return { kind: "agent", agentId: decodeURIComponent(parts[1]!) };
  }
  if (kind === "workspace") {
    if (parts.length >= 3) {
      return { kind: "workspace", hostId: decodeURIComponent(parts[1]!), workspaceId: decodeURIComponent(parts[2]!) };
    }
    return { kind: "workspace", workspaceId: decodeURIComponent(parts[1]!) };
  }
  return null;
}

export interface ParsedSystemWakeBanner {
  kind: "worker" | "sync" | "heartbeat" | "routine";
  summary: string;
  /** True when a heartbeat wake is strictly delayed autonomous archive housekeeping (zero decisions/errors). */
  isArchiveSweep?: boolean;
}

/**
 * Returns true when an automated wake banner duplicates an immediately preceding
 * DispatchCard (single or batched worker completion / session auto-sync) and
 * should fold into that card instead of rendering a second fragmented card.
 */
export function shouldFoldSystemWakeIntoDispatch(
  wake: ParsedSystemWakeBanner | null,
): wake is { kind: "worker" | "sync"; summary: string } {
  return wake !== null && (wake.kind === "worker" || wake.kind === "sync");
}

/**
 * Strips inline/block markdown noise (horizontal rules, heading hashes, links,
 * stray ellipsis-only lines) so DispatchCard summary previews stay crisp.
 */
export function stripMarkdownForPreview(text: string): string {
  const cleaned = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line) && !/^(?:\.{2,}|…)$/.test(line))
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, "")
        .replace(/^(?:>+\s*|[-*+]\s+)/, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^[-*_.\s…]+$/.test(line))
    .join("\n")
    .trim();

  if (!cleaned || /^[-*_.\s…]+$/.test(cleaned)) return "";
  return cleaned;
}

/**
 * Strips legacy standalone routing echo headers such as
 * "→ `VM-8-247-tencentos / hot_graphv3 / easygraph`" on line 1 of an assistant
 * reply when followed by real body content, keeping replies natural and clean.
 */
export function stripLeadingRouteEchoLine(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const match = normalized.match(
    /^\s*(?:→|->)\s*`?[^`\n]+\s+\/\s+[^`\n]+`?\s*\n+([\s\S]+)$/,
  );
  if (!match) return text;
  const rest = match[1]?.trimStart() ?? "";
  return rest.length > 0 ? rest : text;
}

/**
 * Recognizes system-generated wake/sync/heartbeat/routine prompts injected into
 * Personal Bot's thread so the UI renders them as compact 1-line banners instead of
 * sprawling raw user bubbles, and keeps them out of composer Up-Arrow input history.
 */
export function parseSystemWakeBanner(rawText: string): ParsedSystemWakeBanner | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const firstLine = trimmed.split("\n")[0]?.trim() ?? "";

  if (firstLine.startsWith("[Worker Event · Auto-Report]")) {
    return {
      kind: "worker",
      summary: firstLine.slice("[Worker Event · Auto-Report]".length).trim(),
    };
  }
  if (firstLine.startsWith("[Worker Events · Batched Auto-Report")) {
    const countMatch = firstLine.match(/\((\d+)\)/);
    return {
      kind: "worker",
      summary: countMatch ? `${countMatch[1]} updates` : "",
    };
  }
  if (firstLine.startsWith("[Session Activity · Auto-Sync]")) {
    return {
      kind: "sync",
      summary: firstLine.slice("[Session Activity · Auto-Sync]".length).trim(),
    };
  }
  if (firstLine.startsWith("[Session Handed Off by User · Takeover]")) {
    return {
      kind: "sync",
      summary: firstLine.slice("[Session Handed Off by User · Takeover]".length).trim(),
    };
  }
  if (firstLine.startsWith("[Proactive Chief-of-Staff Heartbeat")) {
    const isArchiveSweep =
      trimmed.includes("Autonomous Archive Review") &&
      !trimmed.includes("Uninvestigated Error Sessions:") &&
      !trimmed.includes("Open items under PROJECTS.md -> Needs Your Call");
    const bullets = trimmed
      .split("\n")
      .slice(1)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("- "))
      .map((l) => l.replace(/^-\s+/, ""));
    const lead = bullets[0] ? formatReplyQuotePreview(bullets[0], 64) : "";
    const extra = bullets.length > 1 ? ` (+${bullets.length - 1})` : "";
    return {
      kind: "heartbeat",
      summary: lead ? `${lead}${extra}` : "",
      ...(isArchiveSweep ? { isArchiveSweep: true } : {}),
    };
  }
  if (firstLine.startsWith("[Scheduled Routine:")) {
    return {
      kind: "routine",
      summary: firstLine.replace(/^\[Scheduled Routine:\s*/, "").replace(/\]$/, "").trim(),
    };
  }
  return null;
}

const BARE_HEX_ID_RE = /^[0-9a-f]{6,12}(?:-[0-9a-f]{4,}){0,4}$/i;
const SLASH_ONLY_RE = /^\/[a-z0-9_-]+(?:\s+.*)?$/i;
const RESUME_SESSION_PREFIX_RE =
  /^(?:resume\s+(?:pi|claude(?:\s*code)?|codex|opencode|gemini|antigravity)?\s*session\s*[:：]?\s*|接续(?:这个)?\s*(?:pi|claude(?:\s*code)?|codex|opencode|gemini|antigravity)?\s*session\s*(?:任务)?\s*[:：]?\s*)/i;
const LEADING_HARNESS_RE =
  /^(?:pi|claude(?:\s*code)?|codex|opencode|gemini|antigravity)\s*[:：·\-—\s]+/i;

function inferProviderFromText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (/^(?:pi\b|resume\s+pi\b|接续(?:这个)?\s*pi\b)/i.test(trimmed)) return "pi";
  if (/^(?:claude\b|resume\s+claude\b|接续(?:这个)?\s*claude\b)/i.test(trimmed)) return "claude";
  if (/^(?:codex\b|resume\s+codex\b|接续(?:这个)?\s*codex\b)/i.test(trimmed)) return "codex";
  if (/^(?:opencode\b|resume\s+opencode\b)/i.test(trimmed)) return "opencode";
  if (/^(?:gemini\b|resume\s+gemini\b)/i.test(trimmed)) return "gemini";
  return undefined;
}

function truncateVisual(input: string, maxUnits: number): string {
  let units = 0;
  let out = "";
  for (const ch of input) {
    const w = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(ch) ? 1.45 : 1;
    if (units + w > maxUnits) {
      return `${out.trimEnd()}…`;
    }
    out += ch;
    units += w;
  }
  return out;
}

export interface AgentMentionDisplayInput {
  agentId: string;
  entityTitle?: string;
  workspaceName?: string;
  provider?: string;
  fallbackText?: string;
}

export interface AgentMentionDisplay {
  label: string;
  providerBase?: string;
  tooltip: string;
}

/**
 * Resolves a unified, compact chat-member pill label & harness provider for any worker
 * mention (`paseo://agent/...` or inline agent ID), so long task titles and short hex IDs
 * pointing to the same worker render as one consistent member capsule.
 */
export function resolveAgentMentionDisplay(
  input: AgentMentionDisplayInput,
): AgentMentionDisplay {
  const shortId = input.agentId.slice(0, 7);
  const rawProvider = (input.provider ?? "").trim();
  const providerBase =
    (rawProvider ? rawProvider.split("/")[0]?.trim().toLowerCase() : undefined) ||
    inferProviderFromText(input.entityTitle) ||
    inferProviderFromText(input.fallbackText);

  const isUsableTitle = (s: string | undefined): s is string => {
    const t = (s ?? "").trim();
    if (!t) return false;
    if (BARE_HEX_ID_RE.test(t)) return false;
    if (SLASH_ONLY_RE.test(t) && t.length <= 24) return false;
    return true;
  };

  let base = isUsableTitle(input.entityTitle)
    ? input.entityTitle.trim()
    : isUsableTitle(input.fallbackText)
      ? input.fallbackText.trim()
      : "";

  // Strip "Resume pi session ..." / "接续这个pi session任务: ..." boilerplate
  if (base && RESUME_SESSION_PREFIX_RE.test(base)) {
    const remainder = base.replace(RESUME_SESSION_PREFIX_RE, "").trim();
    if (!remainder || BARE_HEX_ID_RE.test(remainder)) {
      base = "";
    } else {
      base = remainder;
    }
  }

  // Strip leading redundant harness name since the harness icon sits inside the pill
  if (base && providerBase) {
    const stripped = base.replace(LEADING_HARNESS_RE, "").trim();
    if (stripped.length >= 2 && !BARE_HEX_ID_RE.test(stripped)) {
      base = stripped;
    }
  }

  const wsName = (input.workspaceName ?? "").trim();
  let label: string;
  if (base) {
    label = truncateVisual(base, 20);
  } else if (wsName) {
    label = `${truncateVisual(wsName, 14)} · ${input.agentId.slice(0, 4)}`;
  } else {
    label = shortId;
  }

  const tooltipParts = [
    providerBase ? providerBase : null,
    wsName || null,
    input.entityTitle?.trim() || input.fallbackText?.trim() || null,
    `(${input.agentId.slice(0, 8)})`,
  ].filter((p): p is string => Boolean(p));

  return {
    label,
    providerBase,
    tooltip: tooltipParts.join(" · "),
  };
}

/**
 * Strips raw Markdown syntax and collapses paseo://agent/... links into concise @mentions
 * so quoted reply previews (in the composer bar, sent prompt, and user message bubble)
 * never leak raw `**`/`-`/backticks or slice URLs in half.
 */
export function formatReplyQuotePreview(rawMarkdown: string, maxUnits = 96): string {
  let text = rawMarkdown.replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  // Collapse fenced code blocks into a compact placeholder
  text = text.replace(/```[\w.+-]*\n?[\s\S]*?```/g, " [code] ");

  // Replace complete Markdown links [label](url)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, rawLabel: string, url: string) => {
    const label = rawLabel.trim();
    const agentMatch = url.match(/^paseo:\/\/agent\/[^/]+\/([^/?#]+)/i);
    if (agentMatch) {
      const display = resolveAgentMentionDisplay({
        agentId: agentMatch[1]!,
        fallbackText: label,
      });
      return `@${display.label}`;
    }
    return label;
  });

  // Repair legacy truncated Markdown links at the end of older quotes (e.g. `[title](paseo://agent/srv_...`)
  text = text.replace(/\[([^\]]+)\]\((?:paseo:\/\/agent\/[^\s)]*)?$/i, (_m, rawLabel: string) => {
    const cleaned = rawLabel.trim();
    return cleaned ? `@${truncateVisual(cleaned, 20)}` : "";
  });
  text = text.replace(/\[([^\]]+)\]\([^\s)]*$/i, (_m, rawLabel: string) => rawLabel.trim());

  // Strip per-line Markdown prefixes (blockquote, headings, bullet/ordered lists)
  const cleanedLines = text
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^(?:>\s*)+/, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/^(?:[-*+]|\d+\.)\s+/, "")
        .trim(),
    )
    .filter(Boolean);

  let flat = cleanedLines.join(" · ");

  // Strip inline emphasis, strikethrough, and code backticks
  flat = flat
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(^|\s)\*([^*\s][^*]*?)\*(?=\s|$|[.,;:!?，。；：！？])/g, "$1$2")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return truncateVisual(flat, maxUnits);
}

export const INBOX_FEED_CONTEXT_START = "<!-- vesper-inbox-feed-context:start -->";
export const INBOX_FEED_CONTEXT_END = "<!-- vesper-inbox-feed-context:end -->";

/**
 * Strips the invisible server-prepended Unified Inbox recent-feed context block from a
 * persisted `user_message` so UI bubbles, quote parsing, input history, optimistic
 * deduplication, and cross-thread reads show only what the user actually wrote.
 */
export function stripInboxFeedContextBlock(text: string): string {
  if (!text) return text;
  const trimmedStart = text.trimStart();
  if (!trimmedStart.startsWith(INBOX_FEED_CONTEXT_START)) return text;
  const endIdx = trimmedStart.indexOf(INBOX_FEED_CONTEXT_END);
  if (endIdx < 0) return text;
  return trimmedStart.slice(endIdx + INBOX_FEED_CONTEXT_END.length).replace(/^\r?\n+/, "");
}

export interface ParsedQuotedUserMessage {
  quote: string;
  body: string;
}

/**
 * Extracts a leading `> ...` quoted-reply prefix from a user message so the bubble
 * can render it as a native inset quote block above the user's actual reply text.
 */
export function parseQuotedUserMessage(text: string): ParsedQuotedUserMessage | null {
  const cleaned = stripInboxFeedContextBlock(text);
  if (!cleaned) return null;
  const lines = cleaned.replace(/\r\n/g, "\n").split("\n");
  let quoteEnd = 0;
  while (quoteEnd < lines.length && /^>\s?/.test(lines[quoteEnd]!)) {
    quoteEnd++;
  }
  if (quoteEnd === 0) return null;

  const rawQuote = lines
    .slice(0, quoteEnd)
    .map((l) => l.replace(/^>\s?/, "").trim())
    .filter(Boolean)
    .join(" ");
  const body = lines.slice(quoteEnd).join("\n").trim();
  if (!rawQuote || !body) return null;

  return {
    quote: formatReplyQuotePreview(rawQuote, 110),
    body,
  };
}

const STRONG_DECISION_RE =
  /Needs Your Call(?!\??\s*(?:\*{0,2}\s*)?(?:无需|不用|暂无|不需要|no\s+(?:reply|action|decision)\s+needed|none\b))|(?<![不无])需要你(?:拍板|决策|确认)|待拍板|一键拍板|请拍板|等你拍板|待决策|待你确认|请确认(?:下一步|是否)|ready for your decision|please confirm\b|which option\b|approve before\b/i;

const OPTION_PAIR_RE =
  /(?:Option\s*A[\s\S]{1,400}Option\s*B|方案\s*A[\s\S]{1,400}方案\s*B|选项\s*A[\s\S]{1,400}选项\s*B|\b1A\b[\s\S]{1,400}\b1B\b)/i;

const PASSIVE_NO_ACTION_CALL_RE =
  /(?:\*{0,2}|_{0,2})(?:Needs\s+your\s+call\??|是否需要(?:你)?(?:拍板|决策|确认)[？?：:]?|需要你(?:拍板|决策|确认)吗[？?：:]?)(?:\*{0,2}|_{0,2})\s*(?:[：:—–-]\s*)?(?:\*{0,2}|_{0,2})(?:无需(?:回复|操作|拍板|确认)|不用(?:回复|操作|拍板|确认)|暂无需(?:回复|操作|拍板|确认)?|不需要(?:回复|操作|拍板|确认)|暂无|no\s+(?:reply|action|decision)\s+needed|none\b)/i;

const NO_ACTION_RE =
  /(?:^|[\n。；！!？?：:]\s*(?:\*{0,2}|_{0,2})\s*)(?:无需(?:回复|操作|拍板|确认)|不用(?:回复|操作|拍板|确认)|暂无需(?:回复|操作|拍板|确认)|不需要(?:回复|操作|拍板|确认)|no\s+(?:reply|action|decision)\s+needed)/i;

/**
 * Returns true when an assistant reply asks the user to make a decision / choose
 * between options / confirm before proceeding so the UI can show a lightweight
 * read/unread marker on decision-bearing bubbles.
 */
export function isDecisionRequestMessage(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 12) return false;
  if (OPTION_PAIR_RE.test(trimmed)) return true;
  if (PASSIVE_NO_ACTION_CALL_RE.test(trimmed) || NO_ACTION_RE.test(trimmed)) return false;
  if (STRONG_DECISION_RE.test(trimmed)) return true;
  return false;
}

export interface ActiveAtMentionQuery {
  start: number;
  end: number;
  query: string;
}

/**
 * Detects an active `@query` (or full-width `＠query`) token immediately before the
 * cursor for composer topic autocomplete. Ignores emails (e.g. `a@b.com`) by requiring
 * start-of-string or whitespace before `@`.
 */
export function extractActiveAtMentionQuery(
  text: string,
  cursorPos = text.length,
): ActiveAtMentionQuery | null {
  const clamped = Math.max(0, Math.min(text.length, cursorPos));
  const before = text.slice(0, clamped);
  const match = before.match(/(?:^|[\s\u3000])([@＠][^\s\u3000@＠]*)$/);
  if (!match) return null;
  const token = match[1]!;
  const start = clamped - token.length;
  return {
    start,
    end: clamped,
    query: token.slice(1),
  };
}

/**
 * Removes an `@query` range from composer text cleanly after the user picks a topic
 * capsule, preserving surrounding text without leaving awkward leading spaces.
 */
export function stripMentionRange(
  text: string,
  start: number,
  end: number,
): { text: string; cursor: number } {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (!before.trim()) {
    const next = after.replace(/^[ \t]+/, "");
    return { text: next, cursor: 0 };
  }
  const cleanAfter = after.replace(/^[ \t]+/, "");
  const needsSpace = cleanAfter.length > 0 && !/[\s\u3000]$/.test(before);
  const next = `${before}${needsSpace ? " " : ""}${cleanAfter}`;
  return { text: next, cursor: before.length + (needsSpace ? 1 : 0) };
}

export interface DecisionRuleLike {
  threadAgentId: string;
  resolvedAtMs: number;
  resolveAllPrior?: boolean;
  keywords?: readonly string[];
}

/**
 * Returns true when a decision-bearing assistant message has been explicitly marked
 * handled/read by Vesper via `personal_bot_mark_decisions_read`.
 * Never marks future messages created after `rule.resolvedAtMs`.
 */
export function isDecisionResolvedByRules(
  input: {
    threadAgentId: string | null | undefined;
    text: string;
    timestampMs?: number;
  },
  rules: readonly DecisionRuleLike[] | undefined,
): boolean {
  if (!input.threadAgentId || !rules || rules.length === 0) return false;
  const lowerText = input.text.toLowerCase();
  for (const rule of rules) {
    if (rule.threadAgentId !== input.threadAgentId) continue;
    if (
      typeof input.timestampMs === "number" &&
      Number.isFinite(input.timestampMs) &&
      input.timestampMs > rule.resolvedAtMs + 2_000
    ) {
      continue;
    }
    if (rule.resolveAllPrior) return true;
    const keywords = rule.keywords ?? [];
    for (const kw of keywords) {
      const clean = kw.trim().toLowerCase();
      if (clean.length >= 2 && lowerText.includes(clean)) {
        return true;
      }
    }
  }
  return false;
}
