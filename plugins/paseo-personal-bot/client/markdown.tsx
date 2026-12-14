import {
  openExternalUrl,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, ProviderIcon, useToast } from "@getpaseo/plugin/client/ui";
import { Fragment, memo, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  fileUrlToDisplayPath,
  parseFileUrlTarget,
  parseMarkdownBlocks,
  parseMarkdownInline,
  parsePaseoDeepLink,
  resolveAgentMentionDisplay,
  type MarkdownBlock,
  type MarkdownInlineNode,
  type ParsedFileUrlTarget,
} from "../shared/markdown-parser";
import { structurallyEqual } from "../shared/structural-sharing";
import { PASEO_BUTTERFLY_ICON } from "./butterfly-icon";
import {
  resolvePaseoTypography,
  type PaseoTypography,
  usePaseoTypography,
} from "./typography";

type PluginTheme = PluginScreenProps["theme"];

export interface MarkdownAgentEntity {
  agentId: string;
  hostId: string;
  title?: string;
  workspaceName?: string;
  provider?: string;
  status?: string;
}

export interface MarkdownEntityIndex {
  defaultHostId?: string;
  agentsByKey: ReadonlyMap<string, MarkdownAgentEntity>;
  workspacesById: ReadonlyMap<string, { workspaceId: string; hostId: string; title?: string }>;
}

const ABSOLUTE_FILE_PATH_RE =
  /^\/(?:[^\s'"`<>|*?;()[\]{}]+\/)+[^\s'"`<>|*?;()[\]{}]+\.[A-Za-z0-9]{1,10}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?$/;

interface InlineHandlers {
  entityIndex?: MarkdownEntityIndex;
  onOpenAgent?: (hostId: string, agentId: string) => void;
  onOpenWorkspace?: (hostId: string, workspaceId: string) => void;
  onOpenFileLink: (target: ParsedFileUrlTarget) => void;
}

function parseHexRgb(color: string): [number, number, number] | null {
  const m = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const h = m[1]!;
  if (h.length === 3) {
    return [
      Number.parseInt(h[0]! + h[0]!, 16),
      Number.parseInt(h[1]! + h[1]!, 16),
      Number.parseInt(h[2]! + h[2]!, 16),
    ];
  }
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

function isDarkSurface(color: string): boolean {
  const rgb = parseHexRgb(color);
  if (!rgb) return true;
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 < 0.5;
}

function withAlpha(color: string, alpha: number): string {
  const rgb = parseHexRgb(color);
  if (!rgb) return color;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

function tintInlineCodeInk(accent: string, dark: boolean): string {
  const rgb = parseHexRgb(accent);
  if (!rgb) return accent;
  if (!dark) return accent;
  // Lift accent ~34% toward soft white for crisp AA+ legibility on dark obsidian surfaces
  const r = Math.round(rgb[0] + (255 - rgb[0]) * 0.34);
  const g = Math.round(rgb[1] + (255 - rgb[1]) * 0.34);
  const b = Math.round(rgb[2] + (255 - rgb[2]) * 0.34);
  return `rgb(${r}, ${g}, ${b})`;
}

function hasNonAscii(text: string): boolean {
  return /[^\x00-\x7F]/.test(text);
}

function harnessPillTint(providerBase: string | undefined, dark: boolean, fallback: string): string {
  const lower = (providerBase ?? "").trim().toLowerCase();
  if (lower.includes("claude")) return dark ? "#DE7356" : "#C85A38";
  if (lower.includes("codex") || lower === "openai") return dark ? "#CBD5E1" : "#334155";
  if (lower === "pi" || lower.startsWith("pi-") || lower === "pi_agent") {
    return dark ? "#9B9EFF" : "#4F46E5";
  }
  if (lower.includes("opencode")) return dark ? "#7CC4FA" : "#2563EB";
  if (lower.includes("gemini")) return dark ? "#60A5FA" : "#2563EB";
  if (lower.includes("antigravity") || lower === "agy") return dark ? "#B096FF" : "#6D28D9";
  return fallback;
}

const AgentMentionPill = memo(function AgentMentionPill({
  hostId,
  agentId,
  entity,
  fallbackText,
  theme,
  typo,
  onPress,
}: {
  hostId?: string;
  agentId: string;
  entity?: MarkdownAgentEntity;
  fallbackText?: string;
  theme: PluginTheme;
  typo: PaseoTypography;
  onPress?: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const dark = isDarkSurface(theme.colors.surface0);
  const display = useMemo(
    () =>
      resolveAgentMentionDisplay({
        agentId,
        entityTitle: entity?.title,
        workspaceName: entity?.workspaceName,
        provider: entity?.provider,
        fallbackText,
      }),
    [agentId, entity?.provider, entity?.title, entity?.workspaceName, fallbackText],
  );

  const tint = harnessPillTint(display.providerBase, dark, theme.colors.accent);
  const textInk = tintInlineCodeInk(tint, dark);
  const statusDotColor =
    entity?.status === "running"
      ? theme.colors.accent
      : entity?.status === "needs_input"
        ? theme.colors.statusWarning
        : entity?.status === "failed"
          ? theme.colors.statusDanger
          : null;

  // On native iOS/Android, inline <Text> keeps Yoga baseline alignment rock-solid without clipping.
  if (Platform.OS !== "web") {
    return (
      <Text
        onPress={onPress}
        style={{
          fontSize: Math.max(12, typo.content - 1),
          fontWeight: "600",
          color: textInk,
          backgroundColor: withAlpha(tint, dark ? 0.16 : 0.11),
          paddingHorizontal: 5,
          borderRadius: 6,
        }}
      >
        {` @${display.label} `}
      </Text>
    );
  }

  return (
    <Pressable
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      accessibilityRole="link"
      accessibilityLabel={display.tooltip}
      style={({ pressed }) => ({
        display: "inline-flex" as unknown as "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 6,
        paddingVertical: 1.5,
        marginHorizontal: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: withAlpha(tint, hovered || pressed ? (dark ? 0.48 : 0.42) : dark ? 0.28 : 0.22),
        backgroundColor: withAlpha(
          tint,
          pressed ? (dark ? 0.24 : 0.18) : hovered ? (dark ? 0.19 : 0.14) : dark ? 0.12 : 0.085,
        ),
        verticalAlign: "middle" as unknown as undefined,
        cursor: onPress ? ("pointer" as unknown as undefined) : undefined,
        maxWidth: 230,
        ...(Platform.OS === "web"
          ? ({
              transitionProperty: "background-color, border-color",
              transitionDuration: "120ms",
              transform: "translateY(-1px)",
            } as Record<string, unknown>)
          : {}),
      })}
      {...(Platform.OS === "web" ? ({ title: display.tooltip } as Record<string, unknown>) : {})}
    >
      {display.providerBase && ProviderIcon ? (
        <ProviderIcon
          provider={display.providerBase}
          hostId={hostId}
          size={12}
          color={tint}
        />
      ) : (
        <Icon icon={PASEO_BUTTERFLY_ICON} size={11.5} color={tint} />
      )}
      <Text
        numberOfLines={1}
        style={{
          color: textInk,
          fontSize: Math.max(11.5, typo.content - 1.5),
          lineHeight: Math.max(15, typo.content + 1),
          fontWeight: "600",
          flexShrink: 1,
        }}
      >
        {display.label}
      </Text>
      {statusDotColor ? (
        <View
          style={{
            width: 5,
            height: 5,
            borderRadius: 999,
            backgroundColor: statusDotColor,
            flexShrink: 0,
          }}
        />
      ) : null}
    </Pressable>
  );
});

function extractPlainText(nodes: readonly MarkdownInlineNode[]): string {
  return nodes
    .map((n) => (n.type === "text" || n.type === "code" ? n.text : extractPlainText(n.children)))
    .join("");
}

function renderInlineNodes(
  nodes: readonly MarkdownInlineNode[],
  theme: PluginTheme,
  typo: PaseoTypography,
  keyPrefix: string,
  handlers: InlineHandlers,
): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (node.type === "text") {
      return <Fragment key={key}>{node.text}</Fragment>;
    }
    if (node.type === "code") {
      const token = node.text.trim();
      const matchedAgent =
        handlers.entityIndex?.agentsByKey.get(token) ??
        (token.length >= 8 ? handlers.entityIndex?.agentsByKey.get(token.slice(0, 8)) : undefined);
      if (matchedAgent && handlers.onOpenAgent) {
        return (
          <AgentMentionPill
            key={key}
            hostId={matchedAgent.hostId}
            agentId={matchedAgent.agentId}
            entity={matchedAgent}
            fallbackText={token}
            theme={theme}
            typo={typo}
            onPress={() => handlers.onOpenAgent!(matchedAgent.hostId, matchedAgent.agentId)}
          />
        );
      }
      const matchedWs = handlers.entityIndex?.workspacesById.get(token);
      if (matchedWs && handlers.onOpenWorkspace) {
        return (
          <Text
            key={key}
            onPress={() => handlers.onOpenWorkspace!(matchedWs.hostId, matchedWs.workspaceId)}
            style={{
              fontFamily: typo.monoFontFamily,
              fontSize: typo.code,
              backgroundColor: theme.colors.surface2,
              color: theme.colors.accent,
              paddingHorizontal: 5,
              borderRadius: 5,
              textDecorationLine: "underline",
            }}
          >
            {`${token} ↗`}
          </Text>
        );
      }
      if (ABSOLUTE_FILE_PATH_RE.test(token)) {
        return (
          <Text
            key={key}
            onPress={() => handlers.onOpenFileLink(parseFileUrlTarget(token))}
            style={{
              fontFamily: typo.monoFontFamily,
              fontSize: typo.code,
              backgroundColor: theme.colors.surface1,
              color: theme.colors.accent,
              paddingHorizontal: 4,
              borderRadius: 4,
              textDecorationLine: "underline",
            }}
          >
            {node.text}
          </Text>
        );
      }

      const dark = isDarkSurface(theme.colors.surface0);
      return (
        <Text
          key={key}
          style={{
            fontFamily: typo.monoFontFamily,
            fontSize: typo.code,
            backgroundColor: withAlpha(theme.colors.accent, dark ? 0.12 : 0.085),
            color: tintInlineCodeInk(theme.colors.accent, dark),
            paddingHorizontal: 5,
            borderRadius: 5,
          }}
        >
          {node.text}
        </Text>
      );
    }
    if (node.type === "bold") {
      return (
        <Text
          key={key}
          style={{ fontWeight: "700", color: theme.colors.foreground }}
        >
          {renderInlineNodes(node.children, theme, typo, key, handlers)}
        </Text>
      );
    }
    if (node.type === "strike") {
      return (
        <Text
          key={key}
          style={{
            textDecorationLine: "line-through",
            color: theme.colors.foregroundMuted,
          }}
        >
          {renderInlineNodes(node.children, theme, typo, key, handlers)}
        </Text>
      );
    }
    if (node.type === "italic") {
      return (
        <Text key={key} style={{ fontStyle: "italic" }}>
          {renderInlineNodes(node.children, theme, typo, key, handlers)}
        </Text>
      );
    }

    // Link: paseo:// deep link, file:// preview link, or external http(s)/mailto
    const paseoTarget = parsePaseoDeepLink(node.url);
    if (paseoTarget) {
      if (paseoTarget.kind === "agent") {
        const resolved =
          handlers.entityIndex?.agentsByKey.get(paseoTarget.agentId) ??
          (paseoTarget.agentId.length >= 8
            ? handlers.entityIndex?.agentsByKey.get(paseoTarget.agentId.slice(0, 8))
            : undefined);
        const rawHost =
          paseoTarget.hostId && paseoTarget.hostId !== "local"
            ? paseoTarget.hostId
            : undefined;
        const targetHostId =
          rawHost ?? resolved?.hostId ?? handlers.entityIndex?.defaultHostId;
        const targetAgentId = resolved?.agentId ?? paseoTarget.agentId;
        const linkText = extractPlainText(node.children);

        return (
          <AgentMentionPill
            key={key}
            hostId={targetHostId}
            agentId={targetAgentId}
            entity={resolved}
            fallbackText={linkText}
            theme={theme}
            typo={typo}
            onPress={
              targetHostId && handlers.onOpenAgent
                ? () => handlers.onOpenAgent!(targetHostId, targetAgentId)
                : undefined
            }
          />
        );
      }

      return (
        <Text
          key={key}
          onPress={() => {
            if (paseoTarget.kind === "workspace" && handlers.onOpenWorkspace) {
              const resolved = handlers.entityIndex?.workspacesById.get(paseoTarget.workspaceId);
              const rawHost =
                paseoTarget.hostId && paseoTarget.hostId !== "local"
                  ? paseoTarget.hostId
                  : undefined;
              const targetHostId =
                rawHost ?? resolved?.hostId ?? handlers.entityIndex?.defaultHostId;
              const targetWsId = resolved?.workspaceId ?? paseoTarget.workspaceId;
              if (targetHostId) {
                handlers.onOpenWorkspace(targetHostId, targetWsId);
              }
            }
          }}
          style={{
            color: theme.colors.accent,
            textDecorationLine: "underline",
            fontWeight: "600",
          }}
        >
          {renderInlineNodes(node.children, theme, typo, key, {
            ...handlers,
            entityIndex: undefined,
          })}
          {" ↗"}
        </Text>
      );
    }

    const labelText = extractPlainText(node.children);
    const useMonoForFile = node.isFile && !hasNonAscii(labelText);

    return (
      <Text
        key={key}
        onPress={() => {
          if (node.isFile) {
            handlers.onOpenFileLink(parseFileUrlTarget(node.url));
          } else {
            void openExternalUrl(node.url);
          }
        }}
        style={{
          color: theme.colors.accent,
          textDecorationLine: "underline",
          ...(useMonoForFile ? { fontFamily: typo.monoFontFamily, fontSize: typo.code } : {}),
        }}
      >
        {renderInlineNodes(node.children, theme, typo, key, handlers)}
      </Text>
    );
  });
}

function bulletForDepth(depth: number): string {
  if (depth <= 0) return "•";
  if (depth === 1) return "◦";
  return "–";
}

interface MarkdownRenderContext {
  theme: PluginTheme;
  typo: PaseoTypography;
  handlers: InlineHandlers;
  showToast: (message: string) => void;
}

/**
 * One memoized Markdown block. While a long reply streams, `parseMarkdownBlocks` yields fresh
 * block objects every delta; structurally unchanged earlier blocks skip inline re-parsing and
 * reconciliation so only the growing tail block re-renders.
 */
const MarkdownBlockView = memo(
  function MarkdownBlockView({
    block,
    bi,
    ctx,
  }: {
    block: MarkdownBlock;
    bi: number;
    ctx: MarkdownRenderContext;
  }) {
    const { theme, typo, handlers } = ctx;
    const uiFont = typo.uiFontFamily ? { fontFamily: typo.uiFontFamily } : undefined;
    const renderInline = (inlineText: string, keyPrefix: string) =>
      renderInlineNodes(parseMarkdownInline(inlineText), theme, typo, keyPrefix, handlers);
    const toast = { show: (message: string, _options?: unknown) => ctx.showToast(message) };

    if (block.type === "heading") {
      const size = typo.headingSize(block.level);
      const lineHeight = typo.headingLineHeight(block.level);
      return (
        <Text
          key={`h-${bi}`}
          selectable
          style={[
            {
              color:
                block.level >= 5
                  ? theme.colors.foregroundMuted
                  : theme.colors.foreground,
              fontSize: size,
              fontWeight: "700",
              lineHeight,
              marginTop: bi > 0 ? 8 : 0,
            },
            uiFont,
          ]}
        >
          {renderInline(block.text, `h-${bi}`)}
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
      const dark = isDarkSurface(theme.colors.surface0);
      return (
        <View
          key={`code-${bi}`}
          {...(Platform.OS === "web"
            ? ({ dataSet: { paseoMarkdownTag: "pre" } } as Record<string, unknown>)
            : {})}
          style={{
            borderRadius: 10,
            borderWidth: 1,
            borderColor: withAlpha(theme.colors.accent, dark ? 0.16 : 0.14),
            backgroundColor: dark ? "#07080C" : theme.colors.surface0,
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
              borderBottomColor: withAlpha(theme.colors.accent, dark ? 0.12 : 0.1),
              backgroundColor: withAlpha(theme.colors.accent, dark ? 0.055 : 0.045),
            }}
          >
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: typo.xs,
                fontFamily: typo.monoFontFamily,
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
              <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
          <Text
            selectable
            style={{
              padding: 12,
              fontFamily: typo.monoFontFamily,
              fontSize: typo.code,
              lineHeight: typo.codeLineHeight,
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
              style={[
                {
                  color: theme.colors.foregroundMuted,
                  fontSize: typo.content,
                  lineHeight: typo.contentLineHeight,
                },
                uiFont,
              ]}
            >
              {renderInline(line, `q-${bi}-${qi}`)}
            </Text>
          ))}
        </View>
      );
    }

    if (block.type === "list") {
      return (
        <View key={`l-${bi}`} style={{ gap: 5, paddingLeft: 2 }}>
          {block.items.map((item, li) => {
            const indentPx = item.depth === 0 ? 0 : 18 + (item.depth - 1) * 16;
            const topGap = li > 0 && item.depth === 0 ? 4 : 0;
            return (
              <View
                key={`li-${li}`}
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 8,
                  paddingLeft: indentPx,
                  marginTop: topGap,
                }}
              >
                <Text
                  style={[
                    {
                      color: theme.colors.foregroundMuted,
                      opacity: item.depth === 0 ? 0.9 : 0.72,
                      fontSize: typo.content,
                      lineHeight: typo.contentLineHeight,
                      minWidth: item.ordered ? 20 : 12,
                    },
                    uiFont,
                  ]}
                >
                  {item.ordered ? item.marker : bulletForDepth(item.depth)}
                </Text>
                <Text
                  selectable
                  style={[
                    {
                      flex: 1,
                      color: theme.colors.foreground,
                      fontSize: typo.content,
                      lineHeight: typo.contentLineHeight,
                    },
                    uiFont,
                  ]}
                >
                  {renderInline(item.text, `l-${bi}-${li}`)}
                </Text>
              </View>
            );
          })}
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
              paddingHorizontal: 10,
              paddingVertical: 7,
              gap: 8,
            }}
          >
            {block.headers.map((h, hi) => (
              <Text
                key={`th-${hi}`}
                style={[
                  {
                    flex: 1,
                    color: theme.colors.foreground,
                    fontSize: typo.base,
                    lineHeight: Math.round(typo.base * 1.4),
                    fontWeight: "600",
                  },
                  uiFont,
                ]}
              >
                {renderInline(h, `th-${bi}-${hi}`)}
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
                paddingHorizontal: 10,
                paddingVertical: 7,
                gap: 8,
              }}
            >
              {block.headers.map((_h, ci) => (
                <Text
                  key={`td-${ci}`}
                  selectable
                  style={[
                    {
                      flex: 1,
                      color: theme.colors.foreground,
                      fontSize: typo.base,
                      lineHeight: Math.round(typo.base * 1.4),
                    },
                    uiFont,
                  ]}
                >
                  {renderInline(row[ci] ?? "", `td-${bi}-${ri}-${ci}`)}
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
        style={[
          {
            color: theme.colors.foreground,
            fontSize: typo.content,
            lineHeight: typo.contentLineHeight,
          },
          uiFont,
        ]}
      >
        {renderInline(block.text, `p-${bi}`)}
      </Text>
    );
  },
  (prev, next) =>
    prev.bi === next.bi &&
    prev.ctx === next.ctx &&
    structurallyEqual(prev.block, next.block, 4),
);

export const MarkdownView = memo(function MarkdownView({
  text,
  theme,
  typography: explicitTypography,
  entityIndex,
  onOpenAgent,
  onOpenWorkspace,
  onOpenFile,
}: {
  text: string;
  theme: PluginTheme;
  typography?: PaseoTypography;
  entityIndex?: MarkdownEntityIndex;
  onOpenAgent?: (hostId: string, agentId: string) => void;
  onOpenWorkspace?: (hostId: string, workspaceId: string) => void;
  onOpenFile?: (target: ParsedFileUrlTarget) => void;
}) {
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const defaultTypo = usePaseoTypography(false, theme.fontSize);
  const typo = explicitTypography ?? defaultTypo ?? resolvePaseoTypography(false);
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);

  const ctx = useMemo<MarkdownRenderContext>(
    () => ({
      theme,
      typo,
      handlers: {
        entityIndex,
        onOpenAgent,
        onOpenWorkspace,
        onOpenFileLink: (target) => {
          if (onOpenFile) {
            onOpenFile(target);
            return;
          }
          const cleanPath = fileUrlToDisplayPath(target.path);
          void copyText(cleanPath);
          const shortName = cleanPath.split("/").pop() || cleanPath;
          toastRef.current.show(`Copied ${shortName}`, { variant: "success" });
        },
      },
      showToast: (message) => toastRef.current.show(message, { variant: "success" }),
    }),
    [entityIndex, onOpenAgent, onOpenFile, onOpenWorkspace, theme, typo],
  );

  return (
    <View style={{ gap: 11, width: "100%" }}>
      {blocks.map((block, bi) => (
        <MarkdownBlockView key={`${block.type}-${bi}`} block={block} bi={bi} ctx={ctx} />
      ))}
    </View>
  );
});
