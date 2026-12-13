import type { TargetLang } from "./contracts";

/**
 * Detects whether a Markdown block is predominantly Chinese (ignoring fenced code,
 * inline code, URLs, and symbols) so "auto" mode can translate CJK -> English and
 * non-CJK -> Simplified Chinese cleanly.
 */
export function detectIsMostlyChinese(text: string): boolean {
  const stripped = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`]+`/g, " ")
    .replace(/https?:\/\/\S+/g, " ");
  let cjk = 0;
  let latin = 0;
  for (let i = 0; i < stripped.length; i++) {
    const code = stripped.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) {
      cjk++;
    } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      latin++;
    }
  }
  if (cjk === 0) return false;
  return cjk * 2.2 >= latin;
}

export function resolveEffectiveTargetLang(
  configured: TargetLang,
  sourceText: string,
): Exclude<TargetLang, "auto"> {
  if (configured !== "auto") return configured;
  return detectIsMostlyChinese(sourceText) ? "en" : "zh-CN";
}

/**
 * Splits long Markdown text into LLM-safe chunks without ever breaking inside a
 * fenced code block or display math block.
 */
export function splitMarkdownIntoSafeChunks(text: string, maxChunkChars = 12_000): string[] {
  if (text.length <= maxChunkChars) return [text];

  const lines = text.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let inDisplayMath = false;

  const flush = () => {
    if (current.length > 0) {
      blocks.push(current.join("\n"));
      current = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inDisplayMath) {
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const ch = marker[0] as "`" | "~";
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = marker.length;
        } else if (fenceChar === ch && marker.length >= fenceLen && trimmed === ch.repeat(trimmed.length)) {
          fenceChar = null;
          fenceLen = 0;
        }
        current.push(line);
        continue;
      }
    }

    if (!fenceChar && trimmed === "$$") {
      inDisplayMath = !inDisplayMath;
      current.push(line);
      continue;
    }

    if (!fenceChar && !inDisplayMath && trimmed === "") {
      current.push(line);
      flush();
      continue;
    }

    current.push(line);
  }
  flush();

  const chunks: string[] = [];
  let buf = "";
  for (const blk of blocks) {
    if (!buf) {
      buf = blk;
      continue;
    }
    if (buf.length + 1 + blk.length <= maxChunkChars) {
      buf += "\n" + blk;
    } else {
      chunks.push(buf);
      buf = blk;
    }
  }
  if (buf) chunks.push(buf);
  return chunks.length > 0 ? chunks : [text];
}

interface ProtectedInlineResult {
  masked: string;
  tokens: string[];
}

/**
 * Masks inline code, inline math, URLs, Markdown link destinations, and inline HTML
 * tags using MT-resilient placeholders so free machine translation preserves inline
 * formatting verbatim.
 */
export function maskInlineMarkdownTokens(line: string): ProtectedInlineResult {
  const tokens: string[] = [];
  const stash = (raw: string): string => {
    const id = tokens.length;
    tokens.push(raw);
    return `@@PT${id}@@`;
  };

  let out = line;

  // 1. Inline code spans (supports double/triple backticks too)
  out = out.replace(/(`+)([^`]+?)\1/g, (m) => stash(m));

  // 2. Inline LaTeX ($...$, excluding currency like $100)
  out = out.replace(/\$(?!\s)([^$\n]+?)(?<!\s)\$/g, (m, inner: string) => {
    if (/^[0-9.,]+$/.test(inner.trim())) return m;
    return stash(m);
  });

  // 3. Markdown images ![alt](url) -> keep verbatim
  out = out.replace(/!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)/g, (m) => stash(m));

  // 4. Markdown links [label](dest) -> protect destination so label can still translate cleanly.
  //    The label excludes "[" so a run of unmatched "[" cannot rescan to end of line per
  //    bracket (O(n^2)); output is unchanged because the label is re-emitted verbatim.
  out = out.replace(
    /(\[[^\[\]]+\])(\([^)\n]+\))/g,
    (_m, labelPart: string, destPart: string) => `${labelPart}${stash(destPart)}`,
  );

  // 5. Autolinks / bare URLs (http, https, file, paseo, mailto)
  out = out.replace(
    /(?:https?|file|paseo):\/\/[^\s<>()\]]+/gi,
    (m) => stash(m),
  );

  // 6. Inline HTML tags (<kbd>, </kbd>, <br/>, etc.). `\s[^<>]*` (not `\s+[^<>]*`, whose two
  //    quantifiers both match whitespace) keeps long whitespace runs linear; same matches.
  out = out.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g, (m) => stash(m));

  return { masked: out, tokens };
}

export function restoreInlineMarkdownTokens(
  translated: string,
  tokens: readonly string[],
): string {
  if (tokens.length === 0) return translated;
  // Tolerate MT engines inserting spaces or changing case inside @@PT0@@
  return translated.replace(/@\s*@\s*P\s*T\s*(\d+)\s*@\s*@/gi, (match, rawIdx: string) => {
    const idx = Number.parseInt(rawIdx, 10);
    if (Number.isInteger(idx) && idx >= 0 && idx < tokens.length) {
      return tokens[idx]!;
    }
    return match;
  });
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(?:[-*_]\s*){3,}$/.test(trimmed);
}

function isTableSeparatorLine(trimmed: string): boolean {
  if (!trimmed.includes("|")) return false;
  const cleaned = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = cleaned.split("|").map((c) => c.trim());
  return cells.length >= 1 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isTableRowLine(trimmed: string): boolean {
  return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 3;
}

interface TranslatableSlot {
  maskedText: string;
  tokens: string[];
  apply: (translatedText: string) => void;
}

/**
 * Translates arbitrary Markdown through a line/segment translator callback while
 * preserving 100% of structural Markdown syntax:
 * - Fenced code blocks (``` / ~~~) -> untouched verbatim
 * - Display math ($$ ... $$) -> untouched verbatim
 * - Headings (# .. ######), blockquotes (> ...), bullet/ordered/task lists -> prefix untouched
 * - Markdown tables -> cell borders & alignment rows untouched, cell prose translated
 * - Inline code, inline LaTeX, link URLs, images, HTML tags -> placeholder-shielded
 */
export async function translateMarkdownWithProtection(
  markdown: string,
  translateBatch: (texts: string[]) => Promise<string[]>,
  options?: { maxBatchChars?: number },
): Promise<string> {
  const maxBatchChars = options?.maxBatchChars ?? 2_400;
  const lines = markdown.split("\n");
  const outLines = [...lines];
  const slots: TranslatableSlot[] = [];

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let inDisplayMath = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    // Handle fenced code blocks
    if (!inDisplayMath) {
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const ch = marker[0] as "`" | "~";
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = marker.length;
        } else if (
          fenceChar === ch &&
          marker.length >= fenceLen &&
          trimmed === ch.repeat(trimmed.length)
        ) {
          fenceChar = null;
          fenceLen = 0;
        }
        continue;
      }
    }
    if (fenceChar) continue;

    // Handle display math blocks
    if (trimmed === "$$") {
      inDisplayMath = !inDisplayMath;
      continue;
    }
    if (inDisplayMath) continue;

    // Blank lines, horizontal rules, table alignment rows -> verbatim
    if (!trimmed || isHorizontalRule(trimmed) || isTableSeparatorLine(trimmed)) {
      continue;
    }

    // Markdown table row -> translate each non-empty cell independently while keeping pipes
    if (isTableRowLine(trimmed)) {
      const leadingSpaces = /^(\s*)/.exec(line)?.[1] ?? "";
      const rawCells = trimmed.slice(1, -1).split("|");
      const translatedCells = [...rawCells];
      const lineIndex = i;

      rawCells.forEach((cell, cellIdx) => {
        const cellTrimmed = cell.trim();
        if (!cellTrimmed) return;
        const { masked, tokens } = maskInlineMarkdownTokens(cellTrimmed);
        if (!hasTranslatableText(masked)) return;
        slots.push({
          maskedText: masked,
          tokens,
          apply: (tr) => {
            const restored = restoreInlineMarkdownTokens(tr, tokens).replace(/\|/g, "\\|").trim();
            translatedCells[cellIdx] = ` ${restored} `;
            outLines[lineIndex] = `${leadingSpaces}|${translatedCells.join("|")}|`;
          },
        });
      });
      continue;
    }

    // Extract structural Markdown prefix (indentation + blockquotes + heading or list marker)
    const prefixMatch =
      /^(\s*(?:>\s*)*(?:(?:#{1,6}\s+)|(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?))?)(.*)$/.exec(
        line,
      );
    const prefix = prefixMatch?.[1] ?? "";
    const content = prefixMatch?.[2] ?? line;
    if (!content.trim()) continue;

    const { masked, tokens } = maskInlineMarkdownTokens(content);
    if (!hasTranslatableText(masked)) continue;

    const lineIndex = i;
    slots.push({
      maskedText: masked,
      tokens,
      apply: (tr) => {
        outLines[lineIndex] = prefix + restoreInlineMarkdownTokens(tr, tokens);
      },
    });
  }

  if (slots.length === 0) {
    return markdown;
  }

  // Batch slots under maxBatchChars for speed & rate-limit friendliness
  let cursor = 0;
  while (cursor < slots.length) {
    const batch: TranslatableSlot[] = [];
    let batchLen = 0;
    while (cursor < slots.length) {
      const nextSlot = slots[cursor]!;
      const cost = nextSlot.maskedText.length + 12;
      if (batch.length > 0 && batchLen + cost > maxBatchChars) break;
      batch.push(nextSlot);
      batchLen += cost;
      cursor++;
    }
    const translatedList = await translateBatch(batch.map((s) => s.maskedText));
    for (let j = 0; j < batch.length; j++) {
      const tr = translatedList[j];
      if (typeof tr === "string" && tr.length > 0) {
        batch[j]!.apply(tr);
      }
    }
  }

  return outLines.join("\n");
}

function hasTranslatableText(masked: string): boolean {
  const withoutTokens = masked.replace(/@@PT\d+@@/g, "").trim();
  // Must contain at least one letter or CJK character
  return /[\p{L}]/u.test(withoutTokens);
}

/**
 * Counts fenced code block delimiter lines to detect whether an LLM truncated or
 * corrupted code fences.
 */
export function countCodeFenceDelimiters(markdown: string): number {
  let count = 0;
  for (const line of markdown.split("\n")) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
      count++;
    }
  }
  return count;
}
