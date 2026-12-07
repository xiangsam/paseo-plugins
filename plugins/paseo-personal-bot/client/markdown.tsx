import {
  openExternalUrl,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Fragment, memo, useMemo, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";

type PluginTheme = PluginScreenProps["theme"];

type Block =
  | { type: "heading"; level: number; text: string }
  | { type: "code"; lang: string; content: string }
  | { type: "hr" }
  | { type: "quote"; lines: string[] }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "paragraph"; text: string };

const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
});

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

function parseBlocks(raw: string): Block[] {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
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

    // Heading
    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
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

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const pLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? "").trim();
      if (
        !cur ||
        /^(`{3,}|~{3,})/.test(cur) ||
        /^#{1,4}\s+/.test(cur) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(cur) ||
        cur.startsWith(">") ||
        /^[-*+]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur)
      ) {
        break;
      }
      pLines.push(lines[i]!);
      i++;
    }
    blocks.push({ type: "paragraph", text: pLines.join("\n") });
  }

  return blocks;
}

const INLINE_PATTERN =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))/g;

function renderInline(text: string, theme: PluginTheme, keyPrefix: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let idx = 0;

  for (const match of text.matchAll(INLINE_PATTERN)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      parts.push(
        <Fragment key={`${keyPrefix}-t-${idx++}`}>
          {text.slice(lastIndex, start)}
        </Fragment>,
      );
    }
    const token = match[0]!;
    if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <Text
          key={`${keyPrefix}-c-${idx++}`}
          style={{
            fontFamily: MONO_FONT,
            fontSize: 12.5,
            backgroundColor: theme.colors.surface2,
            color: theme.colors.foreground,
            paddingHorizontal: 4,
            borderRadius: 4,
          }}
        >
          {token.slice(1, -1)}
        </Text>,
      );
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      parts.push(
        <Text
          key={`${keyPrefix}-b-${idx++}`}
          style={{ fontWeight: "700", color: theme.colors.foreground }}
        >
          {token.slice(2, -2)}
        </Text>,
      );
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      parts.push(
        <Text
          key={`${keyPrefix}-s-${idx++}`}
          style={{
            textDecorationLine: "line-through",
            color: theme.colors.foregroundMuted,
          }}
        >
          {token.slice(2, -2)}
        </Text>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      parts.push(
        <Text key={`${keyPrefix}-i-${idx++}`} style={{ fontStyle: "italic" }}>
          {token.slice(1, -1)}
        </Text>,
      );
    } else if (token.startsWith("[")) {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
      if (linkMatch) {
        const [, label, url] = linkMatch;
        parts.push(
          <Text
            key={`${keyPrefix}-l-${idx++}`}
            onPress={() => void openExternalUrl(url!)}
            style={{
              color: theme.colors.accent,
              textDecorationLine: "underline",
            }}
          >
            {label}
          </Text>,
        );
      } else {
        parts.push(<Fragment key={`${keyPrefix}-r-${idx++}`}>{token}</Fragment>);
      }
    } else {
      parts.push(<Fragment key={`${keyPrefix}-r-${idx++}`}>{token}</Fragment>);
    }
    lastIndex = start + token.length;
  }

  if (lastIndex < text.length) {
    parts.push(<Fragment key={`${keyPrefix}-e-${idx++}`}>{text.slice(lastIndex)}</Fragment>);
  }

  return parts;
}

export const MarkdownView = memo(function MarkdownView({
  text,
  theme,
}: {
  text: string;
  theme: PluginTheme;
}) {
  const toast = useToast();
  const blocks = useMemo(() => parseBlocks(text), [text]);

  return (
    <View style={{ gap: 8, width: "100%" }}>
      {blocks.map((block, bi) => {
        if (block.type === "heading") {
          const size = block.level === 1 ? 16.5 : block.level === 2 ? 15 : 14;
          return (
            <Text
              key={`h-${bi}`}
              selectable
              style={{
                color: theme.colors.foreground,
                fontSize: size,
                fontWeight: "700",
                lineHeight: size * 1.4,
                marginTop: bi > 0 ? 4 : 0,
              }}
            >
              {renderInline(block.text, theme, `h-${bi}`)}
            </Text>
          );
        }

        if (block.type === "hr") {
          return (
            <View
              key={`hr-${bi}`}
              style={{
                height: 1,
                backgroundColor: theme.colors.border,
                marginVertical: 4,
              }}
            />
          );
        }

        if (block.type === "code") {
          return (
            <View
              key={`code-${bi}`}
              style={{
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderBottomWidth: 1,
                  borderBottomColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontFamily: MONO_FONT,
                  }}
                >
                  {block.lang || "code"}
                </Text>
                <Pressable
                  onPress={() => {
                    void copyText(block.content);
                    toast.show("Copied", { variant: "success" });
                  }}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, padding: 2 }}
                >
                  <Icon name="Copy" size={11} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
              <Text
                selectable
                style={{
                  padding: 10,
                  fontFamily: MONO_FONT,
                  fontSize: 12,
                  lineHeight: 18,
                  color: theme.colors.foreground,
                }}
              >
                {block.content}
              </Text>
            </View>
          );
        }

        if (block.type === "quote") {
          return (
            <View
              key={`q-${bi}`}
              style={{
                borderLeftWidth: 3,
                borderLeftColor: theme.colors.accent,
                paddingLeft: 10,
                paddingVertical: 2,
                gap: 4,
              }}
            >
              {block.lines.map((line, qi) => (
                <Text
                  key={`ql-${qi}`}
                  selectable
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 13,
                    lineHeight: 19,
                  }}
                >
                  {renderInline(line, theme, `q-${bi}-${qi}`)}
                </Text>
              ))}
            </View>
          );
        }

        if (block.type === "list") {
          return (
            <View key={`l-${bi}`} style={{ gap: 4, paddingLeft: 4 }}>
              {block.items.map((item, li) => (
                <View
                  key={`li-${li}`}
                  style={{ flexDirection: "row", alignItems: "flex-start", gap: 7 }}
                >
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 13,
                      lineHeight: 20,
                      minWidth: block.ordered ? 18 : 10,
                    }}
                  >
                    {block.ordered ? `${li + 1}.` : "•"}
                  </Text>
                  <Text
                    selectable
                    style={{
                      flex: 1,
                      color: theme.colors.foreground,
                      fontSize: 13.5,
                      lineHeight: 20,
                    }}
                  >
                    {renderInline(item, theme, `l-${bi}-${li}`)}
                  </Text>
                </View>
              ))}
            </View>
          );
        }

        if (block.type === "table") {
          return (
            <View
              key={`tb-${bi}`}
              style={{
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  backgroundColor: theme.colors.surface2,
                  borderBottomWidth: 1,
                  borderBottomColor: theme.colors.border,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  gap: 8,
                }}
              >
                {block.headers.map((h, hi) => (
                  <Text
                    key={`th-${hi}`}
                    style={{
                      flex: 1,
                      color: theme.colors.foreground,
                      fontSize: 12,
                      fontWeight: "600",
                    }}
                  >
                    {renderInline(h, theme, `th-${bi}-${hi}`)}
                  </Text>
                ))}
              </View>
              {block.rows.map((row, ri) => (
                <View
                  key={`tr-${ri}`}
                  style={{
                    flexDirection: "row",
                    borderTopWidth: ri > 0 ? 1 : 0,
                    borderTopColor: theme.colors.border,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    gap: 8,
                  }}
                >
                  {block.headers.map((_h, ci) => (
                    <Text
                      key={`td-${ci}`}
                      selectable
                      style={{
                        flex: 1,
                        color: theme.colors.foreground,
                        fontSize: 12,
                        lineHeight: 17,
                      }}
                    >
                      {renderInline(row[ci] ?? "", theme, `td-${bi}-${ri}-${ci}`)}
                    </Text>
                  ))}
                </View>
              ))}
            </View>
          );
        }

        return (
          <Text
            key={`p-${bi}`}
            selectable
            style={{
              color: theme.colors.foreground,
              fontSize: 13.5,
              lineHeight: 21,
            }}
          >
            {renderInline(block.text, theme, `p-${bi}`)}
          </Text>
        );
      })}
    </View>
  );
});
