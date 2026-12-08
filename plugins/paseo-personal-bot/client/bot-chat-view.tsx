import { type PluginScreenProps, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ProviderIcon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Animated, Easing, Keyboard, Platform, Pressable, Text, View } from "react-native";
import {
  type DispatchCardData,
  DispatchCardDataSchema,
  type HubHostItem,
  type HubWorkerItem,
  PERSONAL_BOT_CARD_KIND,
} from "../shared/contracts";
import { formatStatusLabel, resolveStatusColor } from "./dispatch-card";
import {
  PermissionRequestCard,
  type PendingPermissionLike,
} from "./question-permission-card";
import { useLiveWorkerStatus } from "./live-worker-status";
import { type ParsedFileUrlTarget, parseSystemWakeBanner } from "../shared/markdown-parser";
import {
  type AnsweredReceipt,
  AnsweredReceiptsRow,
  LiveWorkerStrip,
  type QueuedFollowUp,
  QueuedMessagesStrip,
} from "./live-worker-strip";
import { type MarkdownEntityIndex, MarkdownView } from "./markdown";
import {
  formatShortModelLabel,
  MobileAgentSettingsPanel,
  type ModelChoice,
  ModelPickerPanel,
  type ThinkingChoice,
  ThinkingPickerPanel,
  useHostModels,
} from "./model-picker";
import { messages } from "./translations";
import { type PaseoTypography, usePaseoTypography } from "./typography";
import type { BotChatEntry, BotChatState, BotPermissionResponse } from "./use-bot-chat";
import { ensureWebButterflyStyles, readBotDraft, subscribeWebImeComposition, writeBotDraft } from "./web";

type PluginTheme = PluginScreenProps["theme"];
type TranslateFn = ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"];

export interface ComposerInsertRequest {
  id: number;
  text: string;
  mode?: "append" | "replace";
}

export interface FailedSendState {
  text: string;
  error: string;
}

export interface ReplyQuoteTarget {
  role: "user" | "assistant";
  preview: string;
}

const receiptsMemoryCache = new Map<string, AnsweredReceipt[]>();

function summarizePermissionReceipt(
  perm: PendingPermissionLike,
  response: boolean | BotPermissionResponse,
): { title: string; summary: string; decision: "allow" | "deny" } {
  const title = perm.title || perm.name || "Permission";
  if (typeof response === "boolean") {
    return {
      title,
      summary: title,
      decision: response ? "allow" : "deny",
    };
  }
  const decision = response.behavior === "allow" ? "allow" : "deny";
  const answersObj =
    response.behavior === "allow" &&
    response.updatedInput &&
    typeof response.updatedInput.answers === "object" &&
    response.updatedInput.answers !== null
      ? (response.updatedInput.answers as Record<string, string>)
      : null;
  if (answersObj) {
    const parts = Object.entries(answersObj)
      .map(([q, a]) => {
        const shortQ = q.length > 26 ? `${q.slice(0, 26)}…` : q;
        return `${shortQ}: ${a}`;
      })
      .slice(0, 3);
    return {
      title,
      summary: parts.join(" · ") || title,
      decision,
    };
  }
  return {
    title,
    summary:
      response.selectedActionId
        ? `${title} (${response.selectedActionId})`
        : title,
    decision,
  };
}

interface BotChatViewProps {
  theme: PluginTheme;
  compact: boolean;
  hubLoading?: boolean;
  botName: string;
  botHostId: string;
  activeBotAgentId: string | null;
  configuredProvider: string;
  configuredThinkingOptionId: string;
  pendingUserText: string | null;
  hosts: HubHostItem[];
  dispatchedWorkers: HubWorkerItem[];
  chat: BotChatState;
  busy: boolean;
  onSend: (text: string) => Promise<boolean> | boolean | void;
  entityIndex?: MarkdownEntityIndex;
  insertRequest?: ComposerInsertRequest | null;
  failedSend?: FailedSendState | null;
  onRetryFailedSend?: () => void;
  onDismissFailedSend?: () => void;
  onSelectModel: (choice: ModelChoice) => void;
  onSelectThinking: (choice: ThinkingChoice) => void;
  onOpenWorker: (hostId: string, agentId: string) => void;
  onOpenWorkspace?: (hostId: string, workspaceId: string) => void;
  onOpenFile?: (target: ParsedFileUrlTarget) => void;
}

function normalizeToolName(raw: string): string {
  // Strip MCP server namespaces like "mcp__paseo__personal_bot_overview"
  if (raw.startsWith("mcp__")) {
    const parts = raw.split("__");
    return parts[parts.length - 1] || raw;
  }
  return raw;
}

function formatToolDisplay(
  rawName: string,
  t: TranslateFn,
): { label: string; shortKey: string; icon: string } {
  const name = normalizeToolName(rawName);
  switch (name) {
    case "personal_bot_overview":
      return { label: t("toolInspectOverview"), shortKey: "overview", icon: "Globe" };
    case "personal_bot_dispatch":
      return { label: t("toolDispatchWorker"), shortKey: "dispatch", icon: "Rocket" };
    case "personal_bot_inspect_worker":
      return { label: t("toolInspectWorker"), shortKey: "inspect", icon: "Search" };
    case "personal_bot_message_worker":
      return { label: t("toolMessageWorker"), shortKey: "message", icon: "MessageSquare" };
    case "personal_bot_approve_worker":
      return { label: t("toolApproveWorker"), shortKey: "approve", icon: "ShieldCheck" };
    case "personal_bot_archive_agent":
      return { label: t("toolArchiveAgent"), shortKey: "archive", icon: "Archive" };
    case "personal_bot_archive_workspace":
      return { label: t("toolArchiveWorkspace"), shortKey: "archive", icon: "Trash2" };
    case "personal_bot_projects_read":
      return { label: t("toolProjectsRead"), shortKey: "projects", icon: "FolderKanban" };
    case "personal_bot_projects_update":
      return { label: t("toolProjectsUpdate"), shortKey: "projects", icon: "FolderKanban" };
    case "personal_bot_memory_read":
      return { label: t("toolMemoryRead"), shortKey: "memory", icon: "BookOpen" };
    case "personal_bot_memory_update":
      return { label: t("toolMemoryUpdate"), shortKey: "memory", icon: "Bookmark" };
    case "bash":
      return { label: "bash", shortKey: "bash", icon: "Terminal" };
    case "read":
      return { label: "read", shortKey: "read", icon: "FileText" };
    case "edit":
    case "write":
      return { label: name, shortKey: name, icon: "Pencil" };
    case "codemode":
      return { label: "codemode", shortKey: "codemode", icon: "Cpu" };
    default:
      return { label: name, shortKey: name, icon: "Wrench" };
  }
}

/**
 * Obsidian Prism–native Thinking block:
 * - Reuses Prism's exact testIDs ("op-thinking-streaming" / "op-thinking-done",
 *   "op-thinking-line", "op-thinking-label") so Prism's left-to-right shimmer
 *   sweep automatically activates during streaming.
 */
const PASEO_BUTTERFLY_ICON = {
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 700" fill="none"><path fill="currentColor" d="M291.495 91.399C333.897 104.892 379.155 135.075 416.229 173.191C453.389 211.394 484.429 259.725 495.708 311.251C497.555 319.693 498.865 328.216 499.586 336.776C509.755 326.554 519.867 317.815 529.89 311.547C540.647 304.821 553.808 299.297 568.641 299.785C584.29 300.299 597.395 307.326 607.747 317.632C632.173 341.947 629.612 372.898 619.872 397.936C610.185 422.833 591.557 447.826 572.732 469.124C553.591 490.78 532.713 510.308 516.779 524.318C508.775 531.355 501.936 537.073 497.07 541.052C494.635 543.043 492.689 544.603 491.334 545.679C490.657 546.217 490.126 546.635 489.756 546.926C489.571 547.071 489.425 547.184 489.321 547.265C489.269 547.305 489.227 547.338 489.196 547.362C489.181 547.374 489.168 547.385 489.157 547.393C489.153 547.397 489.147 547.401 489.144 547.403C489.134 547.4 488.837 547.06 473.001 528.499L489.135 547.411C478.157 555.911 462.033 554.334 453.122 543.89C444.213 533.448 445.887 518.094 456.861 509.592C456.863 509.591 456.865 509.588 456.869 509.586C456.88 509.577 456.902 509.561 456.933 509.536C456.997 509.487 457.101 509.404 457.245 509.292C457.533 509.066 457.979 508.715 458.569 508.247C459.749 507.31 461.506 505.901 463.742 504.073C468.216 500.414 474.589 495.088 482.073 488.508C497.114 475.284 516.315 457.282 533.578 437.75C551.157 417.862 565.26 398.01 571.859 381.048C578.403 364.227 575.681 356.302 570.724 351.367C568.928 349.579 567.744 348.902 567.267 348.676C566.888 348.496 566.811 348.52 566.804 348.52C566.605 348.513 563.971 348.537 557.953 352.3C545.161 360.299 528.815 377.492 506.807 403.867C494.927 418.106 481.871 434.435 467.547 451.957C463.709 457.28 459.503 462.538 454.91 467.717L454.702 467.549C420.808 508.347 380.37 553.856 332.335 593.848C301.853 619.226 262.656 622.597 228.642 614.743C194.834 606.936 162.658 587.448 142.217 561.686C108.054 518.631 100.57 469.801 108.223 427.836C115.56 387.606 137.391 351.005 166.502 331.557C161.248 315.813 156.813 299.49 153.519 283.013C142.593 228.368 143.239 167.031 174.28 119.619C186.922 100.31 205.846 89.1535 227.387 85.2773C248.1 81.5504 270.278 84.648 291.495 91.399ZM378.642 206.356C345.773 172.563 307.463 147.917 275.208 137.654C259.096 132.527 246.171 131.514 236.828 133.195C228.314 134.727 222.227 138.497 217.721 145.38C196.712 177.468 193.858 224.004 203.82 273.827C206.532 287.394 210.127 300.834 214.345 313.817C236.45 310.276 260.156 311.463 281.22 317.11C319.621 327.403 357.501 355.419 357.501 405.654C357.501 435.255 339.111 465.136 307.278 473.815C273.211 483.103 238.854 464.822 213.105 427.541C203.716 413.947 194.443 397.766 185.947 379.89C174.028 392.223 163.08 411.953 158.673 436.118C153.128 466.518 158.514 501.286 183.085 532.253C195.993 548.522 217.742 562.031 240.771 567.349C263.594 572.619 284.147 569.24 298.664 557.154C349.383 514.927 390.709 466.547 426.366 422.952C448.879 390.86 453.195 356.06 445.578 321.265C436.703 280.718 411.425 240.06 378.642 206.356ZM306.296 405.722C306.296 384.769 292.223 370.736 267.284 364.051C256.012 361.03 244.156 360.087 233.095 360.771C240.361 375.935 248.168 389.513 255.897 400.704C275.647 429.298 289.989 427.822 293.247 426.934C298.737 425.437 306.296 418.161 306.296 405.722Z"/></svg>`,
} as const;

const PaseoButterflyIcon = memo(function PaseoButterflyIcon({
  size,
  color,
  flapping,
}: {
  size: number;
  color: string;
  flapping: boolean;
}) {
  const flapAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (Platform.OS === "web") {
      ensureWebButterflyStyles();
      return;
    }
    if (!flapping) {
      flapAnim.stopAnimation();
      flapAnim.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(flapAnim, {
          toValue: 1,
          duration: 280,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(flapAnim, {
          toValue: 0.15,
          duration: 240,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(flapAnim, {
          toValue: 1,
          duration: 300,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(flapAnim, {
          toValue: 0,
          duration: 460,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
      flapAnim.setValue(0);
    };
  }, [flapAnim, flapping]);

  if (Platform.OS === "web") {
    return (
      <View
        testID={flapping ? "op-butterfly-flap" : "op-butterfly-rest"}
        style={{
          width: size,
          height: size,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <Icon icon={PASEO_BUTTERFLY_ICON} size={size} color={color} />
      </View>
    );
  }

  return (
    <Animated.View
      testID={flapping ? "op-butterfly-flap" : "op-butterfly-rest"}
      style={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        transform: [
          {
            scaleX: flapAnim.interpolate({
              inputRange: [0, 1],
              outputRange: [1, 0.72],
            }),
          },
          {
            scaleY: flapAnim.interpolate({
              inputRange: [0, 1],
              outputRange: [1, 1.07],
            }),
          },
          {
            rotate: flapAnim.interpolate({
              inputRange: [0, 1],
              outputRange: ["0deg", "-7deg"],
            }),
          },
          {
            translateY: flapAnim.interpolate({
              inputRange: [0, 1],
              outputRange: [0, -1.2],
            }),
          },
        ],
      }}
    >
      <Icon icon={PASEO_BUTTERFLY_ICON} size={size} color={color} />
    </Animated.View>
  );
});

const PrismReasoningBlock = memo(function PrismReasoningBlock({
  text,
  isStreaming,
  theme,
  t,
}: {
  text: string;
  isStreaming: boolean;
  theme: PluginTheme;
  t: TranslateFn;
}) {
  const [expanded, setExpanded] = useState(false);
  const preview = useMemo(() => {
    const lines = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    return lines[lines.length - 1] ?? "";
  }, [text]);

  return (
    <View
      testID={isStreaming ? "op-thinking-streaming" : "op-thinking-done"}
      style={{
        alignSelf: "stretch",
        paddingVertical: 2,
        gap: 6,
      }}
    >
      <Pressable
        onPress={() => setExpanded((v) => !v)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 2,
        }}
      >
        <View
          style={{
            width: 15,
            height: 15,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
            opacity: isStreaming ? 0.95 : 0.68,
          }}
        >
          {expanded ? (
            <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
          ) : (
            <PaseoButterflyIcon
              size={14.5}
              flapping={isStreaming}
              color={isStreaming ? theme.colors.accent : theme.colors.foregroundMuted}
            />
          )}
        </View>
        {expanded ? (
          <Text
            testID="op-thinking-label"
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12.5,
              fontWeight: "500",
              opacity: isStreaming ? 0.9 : 0.72,
            }}
          >
            {isStreaming ? t("thinkingStreamingLabel") : t("thinkingDoneLabel")}
          </Text>
        ) : (
          <Text
            testID="op-thinking-line"
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              flex: 1,
              fontSize: 12.5,
              lineHeight: 18,
              color: theme.colors.foregroundMuted,
              opacity: isStreaming ? 0.88 : 0.6,
            }}
          >
            <Text style={{ fontWeight: "500" }}>
              {isStreaming ? t("thinkingStreamingLabel") : t("thinkingDoneLabel")}
            </Text>
            {preview ? <Text style={{ opacity: 0.78 }}>{`  ${preview}`}</Text> : null}
          </Text>
        )}
      </Pressable>

      {expanded ? (
        <View
          style={{
            marginLeft: 6,
            paddingLeft: 12,
            borderLeftWidth: 1.5,
            borderLeftColor: theme.colors.border,
          }}
        >
          <Text
            selectable
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12.5,
              lineHeight: 19,
              opacity: 0.84,
            }}
          >
            {text}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

interface ToolCallItem {
  key: string;
  name: string;
  status: string;
}

/**
 * Obsidian Prism–styled collapsible tool-call group:
 * Collapses consecutive tool invocations (e.g., 8 reads + bash + overview) into one
 * calm glass-tinted bar instead of 12 noisy vertical rows.
 */
const PrismToolGroupBlock = memo(function PrismToolGroupBlock({
  items,
  theme,
  t,
}: {
  items: ToolCallItem[];
  theme: PluginTheme;
  t: TranslateFn;
}) {
  const [expanded, setExpanded] = useState(false);

  const runningItem = items.find((i) => i.status === "running");
  const hasError = items.some((i) => i.status === "failed" || i.status === "canceled");

  const summaryText = useMemo(() => {
    if (runningItem) {
      const active = formatToolDisplay(runningItem.name, t);
      return items.length > 1
        ? `${active.label} · ${items.length} ${t("toolStepsUnit")}`
        : active.label;
    }
    if (items.length === 1) {
      return formatToolDisplay(items[0].name, t).label;
    }
    const counts = new Map<string, number>();
    for (const item of items) {
      const disp = formatToolDisplay(item.name, t);
      counts.set(disp.shortKey, (counts.get(disp.shortKey) ?? 0) + 1);
    }
    const breakdown = [...counts.entries()]
      .slice(0, 3)
      .map(([k, n]) => (n > 1 ? `${k} ×${n}` : k))
      .join(", ");
    return `${t("toolGroupDonePrefix")} ${items.length} ${t("toolStepsUnit")} · ${breakdown}`;
  }, [items, runningItem, t]);

  const leadingIcon = runningItem
    ? formatToolDisplay(runningItem.name, t).icon
    : hasError
      ? "AlertCircle"
      : items.length === 1
        ? formatToolDisplay(items[0].name, t).icon
        : "Layers";

  return (
    <View
      testID={runningItem ? "op-thinking-streaming" : undefined}
      style={{ alignSelf: "stretch", gap: 6 }}
    >
      <Pressable
        onPress={() => setExpanded((v) => !v)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          paddingHorizontal: 9,
          paddingVertical: 5,
          borderRadius: 9,
          alignSelf: "flex-start",
          maxWidth: "100%",
          backgroundColor: expanded || pressed ? theme.colors.surface2 : theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          opacity: runningItem ? 0.94 : 0.78,
        })}
      >
        <View style={{ width: 14, height: 14, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
          <Icon
            name={leadingIcon}
            size={12.5}
            color={
              runningItem
                ? theme.colors.accent
                : hasError
                  ? theme.colors.statusDanger
                  : theme.colors.foregroundMuted
            }
          />
        </View>
        <Text
          testID={runningItem ? "op-thinking-line" : undefined}
          numberOfLines={1}
          style={{
            color: hasError ? theme.colors.statusDanger : theme.colors.foregroundMuted,
            fontSize: 12,
            fontWeight: "500",
            flexShrink: 1,
          }}
        >
          {summaryText}
        </Text>
        {!runningItem && !hasError ? (
          <Icon name="Check" size={11.5} color={theme.colors.statusSuccess} />
        ) : null}
        {items.length > 1 ? (
          <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            size={11.5}
            color={theme.colors.foregroundMuted}
          />
        ) : null}
      </Pressable>

      {expanded && items.length > 1 ? (
        <View
          testID="tool-call-group-sheet"
          style={{
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            paddingHorizontal: 10,
            paddingVertical: 7,
            gap: 5,
          }}
        >
          {items.map((item) => {
            const disp = formatToolDisplay(item.name, t);
            const itemRunning = item.status === "running";
            const itemError = item.status === "failed" || item.status === "canceled";
            return (
              <View
                key={item.key}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 7,
                  paddingVertical: 1,
                }}
              >
                <Icon
                  name={itemError ? "AlertCircle" : disp.icon}
                  size={12}
                  color={
                    itemRunning
                      ? theme.colors.accent
                      : itemError
                        ? theme.colors.statusDanger
                        : theme.colors.foregroundMuted
                  }
                />
                <Text
                  style={{
                    color: itemError ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                    fontSize: 12,
                    flex: 1,
                  }}
                  numberOfLines={1}
                >
                  {disp.label}
                </Text>
                {!itemRunning && !itemError ? (
                  <Icon name="Check" size={11} color={theme.colors.statusSuccess} />
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

/**
 * Live-updating inline DispatchCard: subscribes to the worker's real-time status
 * across local & remote hosts so historical cards update in-place to "已完成".
 */
function formatCompactProviderLabel(raw?: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length <= 2) return trimmed;
  return `${parts[0]} · ${parts[parts.length - 1]}`;
}

function stripInlineMarkdownForPreview(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .trim();
}

const LiveDispatchCardBlock = memo(function LiveDispatchCardBlock({
  data,
  botHostId,
  theme,
  t,
  onOpenWorker,
}: {
  data: DispatchCardData;
  botHostId: string;
  theme: PluginTheme;
  t: TranslateFn;
  onOpenWorker: (hostId: string, agentId: string) => void;
}) {
  const targetHostId = data.hostId || botHostId;
  const liveStatus = useLiveWorkerStatus(targetHostId, data.agentId, data.status);
  const statusColor = resolveStatusColor(liveStatus, theme.colors);
  const providerLabel = formatCompactProviderLabel(data.provider);
  const cleanSummary = data.summary ? stripInlineMarkdownForPreview(data.summary) : "";

  return (
    <Pressable
      onPress={() => onOpenWorker(targetHostId, data.agentId)}
      style={({ pressed }) => ({
        width: "100%",
        overflow: "hidden",
        borderRadius: 16,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
        padding: 12,
        gap: 8,
      })}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          <View style={{ flexShrink: 0 }}>
            {data.provider && ProviderIcon ? (
              <ProviderIcon
                provider={data.provider.split("/")[0] || data.provider}
                hostId={targetHostId}
                size={13.5}
                color={theme.colors.accent}
              />
            ) : (
              <Icon name="Sparkles" size={12} color={theme.colors.accent} />
            )}
          </View>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11.5,
              flex: 1,
              minWidth: 0,
            }}
          >
            {providerLabel ? `${t("cardHeader")} · ${providerLabel}` : t("cardHeader")}
          </Text>
        </View>
        <View style={{ flexShrink: 0 }}>
          <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
        </View>
      </View>
      <Text
        style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }}
        numberOfLines={2}
        ellipsizeMode="tail"
      >
        {data.taskTitle}
      </Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View
          style={{
            flex: 1,
            minWidth: 0,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            paddingHorizontal: 10,
            paddingVertical: 6,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
            {t("workspaceLabel")}
          </Text>
          <Text
            style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500" }}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {data.hostLabel ? `${data.hostLabel} · ${data.workspaceName}` : data.workspaceName}
          </Text>
        </View>
        <View
          style={{
            flex: 1,
            minWidth: 0,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            paddingHorizontal: 10,
            paddingVertical: 6,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
            {t("statusLabel")}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 999,
                backgroundColor: statusColor,
                flexShrink: 0,
              }}
            />
            <Text
              style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500", flex: 1 }}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {formatStatusLabel(liveStatus, t)}
            </Text>
          </View>
        </View>
      </View>
      {cleanSummary ? (
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            lineHeight: 18,
          }}
          numberOfLines={3}
          ellipsizeMode="tail"
        >
          {cleanSummary}
        </Text>
      ) : null}
    </Pressable>
  );
});

const UserMessageBlock = memo(function UserMessageBlock({
  text,
  theme,
  typography,
  t,
  compact = false,
  pending = false,
}: {
  text: string;
  theme: PluginTheme;
  typography: PaseoTypography;
  t: TranslateFn;
  compact?: boolean;
  pending?: boolean;
}) {
  const systemWake = parseSystemWakeBanner(text);
  if (systemWake) {
    const label =
      systemWake.kind === "sync"
        ? t("autoSyncBannerLabel")
        : systemWake.kind === "heartbeat"
          ? t("autoHeartbeatBannerLabel")
          : systemWake.kind === "routine"
            ? t("autoRoutineBannerLabel")
            : t("autoWakeBannerLabel");
    const iconName =
      systemWake.kind === "sync"
        ? ("RefreshCw" as const)
        : systemWake.kind === "heartbeat"
          ? ("Activity" as const)
          : systemWake.kind === "routine"
            ? ("Clock" as const)
            : ("Bell" as const);
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 11,
          paddingVertical: 7,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          opacity: 0.88,
        }}
      >
        <Icon name={iconName} size={12.5} color={theme.colors.accent} />
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            flex: 1,
          }}
          numberOfLines={1}
        >
          {systemWake.summary ? `${label} · ${systemWake.summary}` : label}
        </Text>
      </View>
    );
  }

  return (
    <View
      testID="user-message"
      style={{
        width: "100%",
        flexDirection: "row",
        justifyContent: "flex-end",
        opacity: pending ? 0.85 : 1,
      }}
    >
      <View style={{ alignItems: "flex-end", maxWidth: compact ? "86%" : "100%" }}>
        <View
          {...(Platform.OS === "web"
            ? ({ dataSet: { pbUserBubble: "1" } } as Record<string, unknown>)
            : {})}
          style={{
            backgroundColor: theme.colors.surface2,
            borderRadius: compact ? 20 : 16,
            borderTopRightRadius: 6,
            paddingHorizontal: compact ? 15 : 16,
            paddingVertical: compact ? 10 : 12,
            minWidth: 0,
            flexShrink: 1,
          }}
        >
          <Text
            selectable
            style={[
              {
                color: theme.colors.foreground,
                fontSize: typography.content,
                lineHeight: typography.contentLineHeight,
              },
              typography.uiFontFamily ? { fontFamily: typography.uiFontFamily } : undefined,
            ]}
          >
            {text}
          </Text>
        </View>
      </View>
    </View>
  );
});

const AssistantMessageBlock = memo(function AssistantMessageBlock({
  text,
  theme,
  typography,
  t,
  compact = false,
  entityIndex,
  onOpenAgent,
  onOpenWorkspace,
  onOpenFile,
  onReply,
}: {
  text: string;
  theme: PluginTheme;
  typography: PaseoTypography;
  t: TranslateFn;
  compact?: boolean;
  entityIndex?: MarkdownEntityIndex;
  onOpenAgent?: (hostId: string, agentId: string) => void;
  onOpenWorkspace?: (hostId: string, workspaceId: string) => void;
  onOpenFile?: (target: ParsedFileUrlTarget) => void;
  onReply?: (quote: ReplyQuoteTarget) => void;
}) {
  return (
    <View
      testID="assistant-message"
      style={{
        alignSelf: "stretch",
        width: "100%",
        paddingVertical: 2,
        gap: 4,
      }}
    >
      <View
        style={
          compact
            ? {
                width: "100%",
                borderRadius: 20,
                borderTopLeftRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                paddingHorizontal: 15,
                paddingVertical: 13,
                overflow: "hidden",
              }
            : { width: "100%" }
        }
      >
        <MarkdownView
          text={text}
          theme={theme}
          typography={typography}
          entityIndex={entityIndex}
          onOpenAgent={onOpenAgent}
          onOpenWorkspace={onOpenWorkspace}
          onOpenFile={onOpenFile}
        />
      </View>
      {onReply && text.trim().length > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Pressable
            onPress={() =>
              onReply({
                role: "assistant",
                preview: text.replace(/\s+/g, " ").trim().slice(0, 140),
              })
            }
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 6,
              opacity: pressed ? 1 : 0.45,
            })}
          >
            <Icon name="CornerUpLeft" size={11} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("replyAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
});

type RenderBlock =
  | { kind: "user"; key: string; text: string }
  | { kind: "assistant"; key: string; text: string }
  | { kind: "reasoning"; key: string; text: string; isLast: boolean }
  | { kind: "tool_group"; key: string; items: ToolCallItem[] }
  | { kind: "dispatch"; key: string; data: DispatchCardData };

function groupTimelineEntries(entries: BotChatEntry[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  let pendingTools: ToolCallItem[] = [];
  let pendingToolKey = "";

  const flushTools = () => {
    if (pendingTools.length > 0) {
      blocks.push({
        kind: "tool_group",
        key: pendingToolKey,
        items: pendingTools,
      });
      pendingTools = [];
      pendingToolKey = "";
    }
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const item = entry.item;

    if (item.type === "tool_call") {
      const name = "name" in item && typeof item.name === "string" ? item.name : "tool";
      const status =
        "status" in item && typeof item.status === "string" ? item.status : "completed";
      if (!pendingToolKey) pendingToolKey = `tg-${entry.seqStart}`;
      pendingTools.push({
        key: `tc-${entry.seqStart}-${i}`,
        name,
        status,
      });
      continue;
    }

    flushTools();

    if (item.type === "user_message") {
      const text = "text" in item && typeof item.text === "string" ? item.text : "";
      if (text.trim()) {
        blocks.push({ kind: "user", key: `u-${entry.seqStart}`, text });
      }
      continue;
    }

    if (item.type === "assistant_message") {
      const text = "text" in item && typeof item.text === "string" ? item.text : "";
      if (text.trim()) {
        blocks.push({ kind: "assistant", key: `a-${entry.seqStart}`, text });
      }
      continue;
    }

    if (item.type === "reasoning") {
      const text = "text" in item && typeof item.text === "string" ? item.text.trim() : "";
      if (text) {
        blocks.push({
          kind: "reasoning",
          key: `r-${entry.seqStart}`,
          text,
          isLast: i === entries.length - 1,
        });
      }
      continue;
    }

    if (item.type === "plugin" && "kind" in item && item.kind === PERSONAL_BOT_CARD_KIND) {
      const parsed = DispatchCardDataSchema.safeParse("data" in item ? item.data : null);
      if (parsed.success) {
        blocks.push({
          kind: "dispatch",
          key: `p-${entry.seqStart}`,
          data: parsed.data,
        });
      }
    }
  }

  flushTools();
  return blocks;
}

/**
 * Isolated composer so typing keystrokes NEVER re-render the chat timeline or hub screen.
 */
const BotComposer = memo(function BotComposer({
  theme,
  typography,
  compact,
  botHostId,
  hasMessages,
  isRunning,
  busy,
  activeProvider,
  currentModelSpec,
  currentModelLabel,
  currentThinkingId,
  currentThinkingLabel,
  thinkingOptions,
  hostModels,
  sentHistory,
  replyQuote,
  insertRequest,
  hasQueuedItems,
  onClearReplyQuote,
  onSend,
  onQueue,
  onSteerFirstQueued,
  onStop,
  onSelectModel,
  onSelectThinking,
}: {
  theme: PluginTheme;
  typography: PaseoTypography;
  compact: boolean;
  botHostId: string;
  hasMessages: boolean;
  isRunning: boolean;
  busy: boolean;
  activeProvider: string;
  currentModelSpec: string;
  currentModelLabel: string;
  currentThinkingId: string;
  currentThinkingLabel: string;
  thinkingOptions: ThinkingChoice[];
  hostModels: ReturnType<typeof useHostModels>;
  sentHistory: readonly string[];
  replyQuote: ReplyQuoteTarget | null;
  insertRequest: ComposerInsertRequest | null;
  hasQueuedItems: boolean;
  onClearReplyQuote: () => void;
  onSend: (text: string) => Promise<boolean> | boolean | void;
  onQueue: (text: string) => void;
  onSteerFirstQueued: () => void;
  onStop: () => void;
  onSelectModel: (choice: ModelChoice) => void;
  onSelectThinking: (choice: ThinkingChoice) => void;
}) {
  const { t } = useTranslation(messages);
  const [prompt, setPrompt] = useState(() => readBotDraft(botHostId));
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const [composerFocused, setComposerFocused] = useState(false);
  const [openMenu, setOpenMenu] = useState<"none" | "model" | "thinking" | "settings">("none");
  const [mobileModelCameFromSettings, setMobileModelCameFromSettings] = useState(false);

  const openPickerMenu = useCallback(
    (target: "model" | "thinking" | "settings") => {
      if (Platform.OS !== "web" || compact) {
        Keyboard.dismiss();
      }
      setMobileModelCameFromSettings(false);
      setOpenMenu((prev) => (prev === target ? "none" : target));
    },
    [compact],
  );
  const baseMinHeight = compact ? (hasMessages ? 26 : 44) : hasMessages ? 40 : 64;
  const [inputHeight, setInputHeight] = useState<number>(baseMinHeight);
  const isComposingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);
  const historyIdxRef = useRef(-1);
  const savedDraftBeforeHistoryRef = useRef("");
  const lastInsertIdRef = useRef(0);

  useEffect(() => {
    return subscribeWebImeComposition({
      onStart: () => {
        isComposingRef.current = true;
      },
      onEnd: () => {
        isComposingRef.current = false;
        lastCompositionEndRef.current = Date.now();
      },
    });
  }, []);

  useEffect(() => {
    const next = readBotDraft(botHostId);
    setPrompt(next);
  }, [botHostId]);

  const handleChangeText = useCallback(
    (nextText: string) => {
      historyIdxRef.current = -1;
      setPrompt(nextText);
      writeBotDraft(botHostId, nextText);
    },
    [botHostId],
  );

  useEffect(() => {
    if (!insertRequest || insertRequest.id === lastInsertIdRef.current) return;
    lastInsertIdRef.current = insertRequest.id;
    historyIdxRef.current = -1;
    setPrompt((prev) => {
      const next =
        insertRequest.mode === "replace" || !prev.trim()
          ? insertRequest.text
          : `${prev.trimEnd()}\n\n${insertRequest.text}`;
      writeBotDraft(botHostId, next);
      return next;
    });
  }, [botHostId, insertRequest]);

  useEffect(() => {
    if (prompt.length === 0) {
      setInputHeight(baseMinHeight);
    }
  }, [baseMinHeight, prompt.length]);

  const composeWithQuote = useCallback(
    (rawText: string) => {
      if (!replyQuote) return rawText;
      return `> ${replyQuote.preview}\n\n${rawText}`;
    },
    [replyQuote],
  );

  const submit = useCallback(
    (forceSteer = false) => {
      const trimmed = prompt.trim();
      if (!trimmed) {
        if (forceSteer && hasQueuedItems) {
          onSteerFirstQueued();
        }
        return;
      }
      const composed = composeWithQuote(trimmed);
      historyIdxRef.current = -1;
      setPrompt("");
      writeBotDraft(botHostId, "");
      setInputHeight(baseMinHeight);
      if (replyQuote) onClearReplyQuote();

      if ((isRunning || busy) && !forceSteer) {
        onQueue(composed);
        return;
      }

      void onSend(composed);
    },
    [
      baseMinHeight,
      botHostId,
      busy,
      composeWithQuote,
      hasQueuedItems,
      isRunning,
      onClearReplyQuote,
      onQueue,
      onSend,
      onSteerFirstQueued,
      prompt,
      replyQuote,
    ],
  );

  const handleKeyPress = useCallback(
    (event: {
      nativeEvent?: {
        key?: string;
        keyCode?: number;
        shiftKey?: boolean;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        isComposing?: boolean;
      };
      preventDefault?: () => void;
    }) => {
      if (Platform.OS !== "web") return;
      const ne = event.nativeEvent;
      if (!ne) return;

      // Never intercept CJK/IME composition keys (macOS Pinyin / Sogou / Rime / WeType)
      if (
        ne.isComposing ||
        ne.keyCode === 229 ||
        ne.key === "Process" ||
        isComposingRef.current ||
        Date.now() - lastCompositionEndRef.current < 120
      ) {
        return;
      }

      if (ne.key === "Escape" && replyQuote) {
        event.preventDefault?.();
        onClearReplyQuote();
        return;
      }

      if (
        (ne.key === "ArrowUp" || ne.key === "ArrowDown") &&
        !ne.shiftKey &&
        !ne.metaKey &&
        !ne.ctrlKey &&
        !ne.altKey &&
        sentHistory.length > 0 &&
        (promptRef.current.length === 0 || historyIdxRef.current >= 0)
      ) {
        if (ne.key === "ArrowUp") {
          const nextIdx = historyIdxRef.current + 1;
          if (nextIdx < sentHistory.length) {
            event.preventDefault?.();
            if (historyIdxRef.current === -1) {
              savedDraftBeforeHistoryRef.current = promptRef.current;
            }
            historyIdxRef.current = nextIdx;
            const recalled = sentHistory[nextIdx]!;
            setPrompt(recalled);
            writeBotDraft(botHostId, recalled);
          }
          return;
        }
        if (ne.key === "ArrowDown" && historyIdxRef.current >= 0) {
          event.preventDefault?.();
          const nextIdx = historyIdxRef.current - 1;
          historyIdxRef.current = nextIdx;
          const restored =
            nextIdx >= 0 ? sentHistory[nextIdx]! : savedDraftBeforeHistoryRef.current;
          setPrompt(restored);
          writeBotDraft(botHostId, restored);
          return;
        }
      }

      if (ne.key !== "Enter") return;

      const hasMod = Boolean(ne.metaKey || ne.ctrlKey);
      if (typography.sendShortcut === "mod-enter") {
        if (hasMod && !ne.shiftKey && !ne.altKey) {
          event.preventDefault?.();
          submit(isRunning && hasMod);
        }
        return;
      }

      // Default "enter" mode: plain Enter queues when running; Cmd/Ctrl+Enter steers immediately
      if (!ne.shiftKey && !ne.altKey) {
        event.preventDefault?.();
        submit(hasMod);
      }
    },
    [botHostId, isRunning, onClearReplyQuote, replyQuote, sentHistory, submit, typography.sendShortcut],
  );

  const inputWebReset =
    Platform.OS === "web"
      ? ({
          outlineStyle: "none",
          outlineWidth: 0,
          boxShadow: "none",
          resize: "none",
        } as Record<string, unknown>)
      : null;

  const useFloatingPopover = Platform.OS === "web" && !compact;

  return (
    <View style={{ width: "100%", position: "relative", zIndex: 30 }}>
      {useFloatingPopover && openMenu !== "none" ? (
        <Pressable
          onPress={() => setOpenMenu("none")}
          style={
            {
              position: "fixed",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              zIndex: 40,
            } as never
          }
        />
      ) : null}

      {useFloatingPopover && openMenu === "model" ? (
        <View
          style={{
            position: "absolute",
            bottom: "100%",
            left: 0,
            marginBottom: 8,
            zIndex: 50,
            maxWidth: "100%",
          }}
        >
          <ModelPickerPanel
            theme={theme}
            hostId={botHostId}
            loading={hostModels.loading}
            choices={hostModels.choices}
            providers={hostModels.providers}
            currentSpec={currentModelSpec}
            compact={false}
            variant="popover"
            onClose={() => setOpenMenu("none")}
            onSelect={(choice) => {
              setOpenMenu("none");
              onSelectModel(choice);
            }}
          />
        </View>
      ) : null}

      {useFloatingPopover && openMenu === "thinking" && thinkingOptions.length > 0 ? (
        <View
          style={{
            position: "absolute",
            bottom: "100%",
            left: 120,
            marginBottom: 8,
            zIndex: 50,
          }}
        >
          <ThinkingPickerPanel
            theme={theme}
            options={thinkingOptions}
            currentId={currentThinkingId}
            variant="popover"
            onClose={() => setOpenMenu("none")}
            onSelect={(opt) => {
              setOpenMenu("none");
              onSelectThinking(opt);
            }}
          />
        </View>
      ) : null}

      {!useFloatingPopover ? (
        <Modal
          title={openMenu === "model" ? t("modelModalTitle") : t("agentSettingsTitle")}
          icon={
            openMenu === "model" ? (
              <Icon name="Sparkles" size={16} color={theme.colors.accent} />
            ) : undefined
          }
          open={openMenu !== "none"}
          onOpenChange={(open) => {
            if (!open) {
              setOpenMenu("none");
              setMobileModelCameFromSettings(false);
            }
          }}
        >
          <Modal.Content
            scrollable={false}
            style={{ flex: openMenu === "model" ? 1 : undefined, padding: 0 }}
            contentContainerStyle={{
              flex: openMenu === "model" ? 1 : undefined,
              padding: 0,
              gap: 0,
            }}
          >
            {openMenu === "model" ? (
              <View style={{ flex: 1, minHeight: 0 }}>
                {mobileModelCameFromSettings ? (
                  <Pressable
                    onPress={() => {
                      Keyboard.dismiss();
                      setMobileModelCameFromSettings(false);
                      setOpenMenu("settings");
                    }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: 14,
                      paddingVertical: 9,
                      borderBottomWidth: 1,
                      borderBottomColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                    })}
                  >
                    <Icon name="ChevronLeft" size={14} color={theme.colors.foregroundMuted} />
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "500" }}>
                      {t("backToSettings")}
                    </Text>
                  </Pressable>
                ) : null}
                <ModelPickerPanel
                  theme={theme}
                  hostId={botHostId}
                  loading={hostModels.loading}
                  choices={hostModels.choices}
                  providers={hostModels.providers}
                  currentSpec={currentModelSpec}
                  compact={compact}
                  variant="modal"
                  onClose={() => setOpenMenu("none")}
                  onSelect={(choice) => {
                    setOpenMenu("none");
                    setMobileModelCameFromSettings(false);
                    onSelectModel(choice);
                  }}
                />
              </View>
            ) : (
              <MobileAgentSettingsPanel
                theme={theme}
                hostId={botHostId}
                activeProvider={activeProvider}
                currentModelLabel={currentModelLabel}
                thinkingOptions={thinkingOptions}
                currentThinkingId={currentThinkingId}
                currentThinkingLabel={currentThinkingLabel}
                onOpenModels={() => {
                  setMobileModelCameFromSettings(true);
                  setOpenMenu("model");
                }}
                onSelectThinking={(opt) => {
                  setOpenMenu("none");
                  onSelectThinking(opt);
                }}
              />
            )}
          </Modal.Content>
        </Modal>
      ) : null}

      <View
        testID="personal-bot-composer-card"
        {...(Platform.OS === "web"
          ? ({
              dataSet: {
                opComposerCard: "1",
                ...(composerFocused ? { opComposerFocused: "1" } : {}),
              },
            } as Record<string, unknown>)
          : {})}
        style={{
          width: "100%",
          borderRadius: compact ? 24 : 16,
          borderWidth: 1,
          borderColor: composerFocused ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          paddingHorizontal: compact ? 16 : 14,
          paddingTop: compact ? 11 : 12,
          paddingBottom: compact ? 9 : 10,
          gap: compact ? 8 : 10,
        }}
      >
        <TextInput
          value={prompt}
          onChangeText={handleChangeText}
          onFocus={() => setComposerFocused(true)}
          onBlur={() => setComposerFocused(false)}
          onKeyPress={handleKeyPress as never}
          onContentSizeChange={(e) => {
            const nextH = e.nativeEvent?.contentSize?.height;
            if (typeof nextH === "number" && Number.isFinite(nextH)) {
              setInputHeight(Math.max(baseMinHeight, Math.min(180, Math.ceil(nextH))));
            }
          }}
          placeholder={compact ? t("mobileQuickPlaceholder") : t("quickDispatchPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          {...(Platform.OS === "web"
            ? ({ dataSet: { composerInput: "1" } } as Record<string, unknown>)
            : {})}
          style={[
            {
              height: inputHeight,
              minHeight: baseMinHeight,
              maxHeight: 180,
              color: theme.colors.foreground,
              fontSize: typography.content,
              lineHeight: typography.contentLineHeight,
              ...(typography.uiFontFamily ? { fontFamily: typography.uiFontFamily } : {}),
              textAlignVertical: "top",
              borderWidth: 0,
              backgroundColor: "transparent",
              padding: 0,
            },
            inputWebReset,
          ]}
        />

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              flex: 1,
              minWidth: 0,
              flexWrap: "wrap",
            }}
          >
            <Pressable
              testID="combined-model-selector"
              disabled={busy}
              onPress={() => openPickerMenu("model")}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: 999,
                borderWidth: 1,
                borderColor:
                  openMenu === "model" ? theme.colors.accent : theme.colors.border,
                backgroundColor:
                  openMenu === "model" || pressed
                    ? theme.colors.surface2
                    : "transparent",
                maxWidth: "68%",
              })}
            >
              {activeProvider && ProviderIcon ? (
                <View style={{ width: 14, height: 14, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                  <ProviderIcon
                    provider={activeProvider}
                    hostId={botHostId}
                    size={13}
                    color={theme.colors.foreground}
                  />
                </View>
              ) : null}
              <Text
                style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}
                numberOfLines={1}
              >
                {currentModelLabel}
              </Text>
              <Icon name="ChevronDown" size={11.5} color={theme.colors.foregroundMuted} />
            </Pressable>

            {thinkingOptions.length > 0 ? (
              <Pressable
                testID="agent-thinking-selector"
                disabled={busy}
                onPress={() =>
                  openPickerMenu(useFloatingPopover ? "thinking" : "settings")
                }
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor:
                    openMenu === "thinking" ? theme.colors.accent : theme.colors.border,
                  backgroundColor:
                    openMenu === "thinking" || pressed
                      ? theme.colors.surface2
                      : "transparent",
                })}
              >
                <Icon name="Brain" size={12.5} color={theme.colors.foregroundMuted} />
                <Text
                  style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}
                  numberOfLines={1}
                >
                  {currentThinkingLabel}
                </Text>
                <Icon name="ChevronDown" size={11} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {isRunning && prompt.trim().length > 0 ? (
              <Pressable
                onPress={() => submit(false)}
                accessibilityLabel={t("queueWaitingLabel")}
                style={({ pressed }) => ({
                  width: 30,
                  height: 30,
                  borderRadius: 999,
                  backgroundColor: theme.colors.accent,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: pressed ? 0.85 : 1,
                })}
              >
                <Icon name="Clock" size={13.5} color={theme.colors.accentForeground} />
              </Pressable>
            ) : null}
            {isRunning ? (
              <Pressable
                onPress={onStop}
                {...(Platform.OS === "web"
                  ? ({ dataSet: { opStopCircle: "1" } } as Record<string, unknown>)
                  : {})}
                style={({ pressed }) => ({
                  width: 30,
                  height: 30,
                  borderRadius: 999,
                  backgroundColor: theme.colors.statusDanger,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: pressed ? 0.8 : 1,
                })}
              >
                <Icon name="Square" size={11} color={theme.colors.accentForeground} />
              </Pressable>
            ) : (
              <Pressable
                disabled={prompt.trim().length === 0}
                onPress={() => submit(false)}
                style={({ pressed }) => ({
                  width: 30,
                  height: 30,
                  borderRadius: 999,
                  backgroundColor:
                    prompt.trim().length === 0
                      ? theme.colors.surface2
                      : theme.colors.accent,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: pressed ? 0.85 : 1,
                })}
              >
                <Icon
                  name="ArrowUp"
                  size={15}
                  color={
                    prompt.trim().length === 0
                      ? theme.colors.foregroundMuted
                      : theme.colors.accentForeground
                  }
                />
              </Pressable>
            )}
          </View>
        </View>
      </View>
    </View>
  );
});

/**
 * Measures the exact vertical overlap between this screen's container and the
 * native mobile soft keyboard using window coordinates.
 *
 * Unlike RN's built-in KeyboardAvoidingView (which breaks inside host headers
 * like Paseo's CompactHeader unless keyboardVerticalOffset is hardcoded per
 * device), measureInWindow computes exact overlap across Dynamic Island / Notch /
 * iPad / Chinese IME toolbar height changes, and returns 0 when Android
 * adjustResize already shrank the viewport.
 */
function useNativeKeyboardOverlap(
  containerRef: {
    current: {
      measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void;
    } | null;
  },
  onShow?: () => void,
): number {
  const [overlap, setOverlap] = useState(0);
  const onShowRef = useRef(onShow);
  onShowRef.current = onShow;

  useEffect(() => {
    if (Platform.OS === "web") return;

    const updateFromEvent = (e: {
      endCoordinates?: { screenY?: number; height?: number };
    }) => {
      const kbHeight = e.endCoordinates?.height ?? 0;
      const kbTopY = e.endCoordinates?.screenY ?? 0;
      if (kbHeight <= 0) {
        setOverlap(0);
        return;
      }
      const node = containerRef.current;
      if (node && typeof node.measureInWindow === "function" && kbTopY > 0) {
        node.measureInWindow((_x, y, _w, h) => {
          if (typeof y === "number" && typeof h === "number" && h > 0) {
            const containerBottom = y + h;
            setOverlap(Math.max(0, Math.ceil(containerBottom - kbTopY)));
          } else {
            setOverlap(Platform.OS === "ios" ? Math.ceil(kbHeight) : 0);
          }
          onShowRef.current?.();
        });
      } else {
        setOverlap(Platform.OS === "ios" ? Math.ceil(kbHeight) : 0);
        onShowRef.current?.();
      }
    };

    const handleHide = () => {
      setOverlap(0);
    };

    const subs =
      Platform.OS === "ios"
        ? [
            Keyboard.addListener("keyboardWillShow", updateFromEvent),
            Keyboard.addListener("keyboardDidShow", updateFromEvent),
            Keyboard.addListener("keyboardWillHide", handleHide),
            Keyboard.addListener("keyboardDidHide", handleHide),
          ]
        : [
            Keyboard.addListener("keyboardDidShow", updateFromEvent),
            Keyboard.addListener("keyboardDidHide", handleHide),
          ];

    return () => {
      for (const s of subs) s.remove();
    };
  }, [containerRef]);

  return overlap;
}

export function BotChatView({
  theme,
  compact,
  hubLoading = false,
  botName,
  botHostId,
  activeBotAgentId,
  configuredProvider,
  configuredThinkingOptionId,
  pendingUserText,
  hosts,
  dispatchedWorkers,
  chat,
  busy,
  entityIndex,
  insertRequest,
  failedSend,
  onRetryFailedSend,
  onDismissFailedSend,
  onSend,
  onSelectModel,
  onSelectThinking,
  onOpenWorker,
  onOpenWorkspace,
  onOpenFile,
}: BotChatViewProps) {
  const { t } = useTranslation(messages);
  const typography = usePaseoTypography(compact);
  const containerRef = useRef<View | null>(null);
  const scrollRef = useRef<{ scrollToEnd?: (opts?: { animated?: boolean }) => void } | null>(null);
  const isNearBottomRef = useRef(true);
  const keyboardOverlap = useNativeKeyboardOverlap(containerRef, () => {
    if (isNearBottomRef.current) {
      setTimeout(() => {
        scrollRef.current?.scrollToEnd?.({ animated: true });
      }, 60);
    }
  });
  const initialSnappedAgentRef = useRef<string | null>(null);
  const hostModels = useHostModels(botHostId);

  const isRunning =
    chat.agent?.status === "running" || chat.agent?.status === "initializing";
  const pendingPermissions = chat.agent?.pendingPermissions ?? [];
  const hasMessages =
    chat.entries.length > 0 ||
    Boolean(pendingUserText) ||
    isRunning ||
    pendingPermissions.length > 0;
  const isHydrating =
    hubLoading || (Boolean(activeBotAgentId) && !chat.hydrated);

  const blocks = useMemo(() => groupTimelineEntries(chat.entries), [chat.entries]);

  const activeProvider =
    chat.agent?.provider ||
    (configuredProvider.includes("/")
      ? configuredProvider.slice(0, configuredProvider.indexOf("/"))
      : configuredProvider) ||
    "";
  const activeModelId =
    chat.agent?.model ||
    (configuredProvider.includes("/")
      ? configuredProvider.slice(configuredProvider.indexOf("/") + 1)
      : "");
  const currentModelSpec = activeModelId
    ? `${activeProvider}/${activeModelId}`
    : activeProvider;

  const matchedModelChoice = useMemo(
    () =>
      hostModels.choices.find(
        (c) =>
          c.fullSpec === currentModelSpec ||
          (c.provider === activeProvider && c.modelId === activeModelId),
      ) ?? null,
    [activeModelId, activeProvider, currentModelSpec, hostModels.choices],
  );

  const rawModelLabel =
    matchedModelChoice?.label || formatShortModelLabel(activeProvider, activeModelId || null);
  const currentModelLabel = rawModelLabel.includes(" · ")
    ? rawModelLabel.slice(0, rawModelLabel.indexOf(" · ")).trim()
    : rawModelLabel;

  const thinkingOptions = matchedModelChoice?.thinkingOptions ?? [];
  const currentThinkingId =
    chat.agent?.thinkingOptionId ||
    configuredThinkingOptionId ||
    matchedModelChoice?.defaultThinkingOptionId ||
    thinkingOptions.find((o) => o.isDefault)?.id ||
    "";
  const currentThinkingLabel =
    thinkingOptions.find((o) => o.id === currentThinkingId)?.label ||
    currentThinkingId ||
    t("defaultThinkingLabel");

  // Reset sticky-bottom snap flag only when switching to a different bot thread
  useEffect(() => {
    if (initialSnappedAgentRef.current !== activeBotAgentId) {
      initialSnappedAgentRef.current = null;
      isNearBottomRef.current = true;
    }
  }, [activeBotAgentId]);

  const handleScroll = useCallback(
    (event: {
      nativeEvent?: {
        contentOffset?: { y: number };
        contentSize?: { height: number };
        layoutMeasurement?: { height: number };
      };
    }) => {
      const ne = event.nativeEvent;
      if (!ne?.contentOffset || !ne.contentSize || !ne.layoutMeasurement) return;
      const distFromBottom =
        ne.contentSize.height - (ne.contentOffset.y + ne.layoutMeasurement.height);
      isNearBottomRef.current = distFromBottom < 96;
    },
    [],
  );

  // Instant non-animated snap to bottom on initial load & live streaming (zero top-to-bottom sweep!)
  const handleContentSizeChange = useCallback(() => {
    if (!hasMessages) return;
    if (initialSnappedAgentRef.current !== activeBotAgentId) {
      initialSnappedAgentRef.current = activeBotAgentId;
      scrollRef.current?.scrollToEnd?.({ animated: false });
      return;
    }
    if (isNearBottomRef.current) {
      scrollRef.current?.scrollToEnd?.({ animated: false });
    }
  }, [activeBotAgentId, hasMessages]);

  const toast = useToast();
  const [replyQuote, setReplyQuote] = useState<ReplyQuoteTarget | null>(null);
  const [localInsert, setLocalInsert] = useState<ComposerInsertRequest | null>(null);
  const insertSeqRef = useRef(1000);
  const effectiveInsert = useMemo(() => {
    if (!insertRequest) return localInsert;
    if (!localInsert) return insertRequest;
    return insertRequest.id >= localInsert.id ? insertRequest : localInsert;
  }, [insertRequest, localInsert]);

  const pushComposerInsert = useCallback((text: string, mode: "append" | "replace" = "replace") => {
    insertSeqRef.current += 1;
    setLocalInsert({ id: insertSeqRef.current, text, mode });
  }, []);

  const [queuedItems, setQueuedItems] = useState<QueuedFollowUp[]>([]);
  const [queuePausedOnError, setQueuePausedOnError] = useState(false);
  const prevRunningRef = useRef(isRunning);
  const drainingQueueRef = useRef(false);

  const enqueueFollowUp = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      setQueuedItems((prev) => [
        ...prev,
        { id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text: trimmed, createdAt: Date.now() },
      ]);
      toast.show(t("queueAddedToast"), { variant: "info" });
    },
    [t, toast],
  );

  const steerQueuedItem = useCallback(
    (id: string) => {
      setQueuePausedOnError(false);
      let targetText = "";
      setQueuedItems((prev) => {
        const hit = prev.find((q) => q.id === id);
        if (hit) targetText = hit.text;
        return prev.filter((q) => q.id !== id);
      });
      if (targetText) {
        void onSend(targetText);
      }
    },
    [onSend],
  );

  const steerFirstQueued = useCallback(() => {
    const first = queuedItems[0];
    if (first) steerQueuedItem(first.id);
  }, [queuedItems, steerQueuedItem]);

  const editQueuedItem = useCallback(
    (id: string) => {
      let targetText = "";
      setQueuedItems((prev) => {
        const hit = prev.find((q) => q.id === id);
        if (hit) targetText = hit.text;
        return prev.filter((q) => q.id !== id);
      });
      if (targetText) {
        pushComposerInsert(targetText, "replace");
      }
    },
    [pushComposerInsert],
  );

  const removeQueuedItem = useCallback((id: string) => {
    setQueuedItems((prev) => prev.filter((q) => q.id !== id));
  }, []);

  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = isRunning;

    if (wasRunning && !isRunning && queuedItems.length > 0) {
      if (chat.error || chat.agent?.status === "error") {
        setQueuePausedOnError(true);
        return;
      }
      if (!queuePausedOnError && !busy && !drainingQueueRef.current) {
        const [next, ...rest] = queuedItems;
        if (!next) return;
        drainingQueueRef.current = true;
        setQueuedItems(rest);
        void Promise.resolve(onSend(next.text)).finally(() => {
          drainingQueueRef.current = false;
        });
      }
    }
  }, [busy, chat.agent?.status, chat.error, isRunning, onSend, queuePausedOnError, queuedItems]);

  const sentHistory = useMemo(() => {
    const list: string[] = [];
    for (let i = chat.entries.length - 1; i >= 0 && list.length < 40; i--) {
      const item = chat.entries[i]?.item;
      if (item?.type === "user_message" && "text" in item && typeof item.text === "string") {
        const txt = item.text.trim();
        if (txt && !parseSystemWakeBanner(txt)) {
          if (list[list.length - 1] !== txt) list.push(txt);
        }
      }
    }
    return list;
  }, [chat.entries]);

  const receiptThreadKey = activeBotAgentId || botHostId;
  const [receipts, setReceipts] = useState<AnsweredReceipt[]>(
    () => receiptsMemoryCache.get(receiptThreadKey) ?? [],
  );
  useEffect(() => {
    setReceipts(receiptsMemoryCache.get(receiptThreadKey) ?? []);
  }, [receiptThreadKey]);

  const handleRespondPermissionWithReceipt = useCallback(
    async (
      perm: PendingPermissionLike,
      requestId: string,
      response: boolean | BotPermissionResponse,
    ) => {
      const res = await chat.respondPermission(requestId, response);
      if (res.ok) {
        const summary = summarizePermissionReceipt(perm, response);
        const nextReceipt: AnsweredReceipt = {
          id: requestId,
          title: summary.title,
          summary: summary.summary,
          decision: summary.decision,
          answeredAt: Date.now(),
        };
        setReceipts((prev) => {
          const updated = [...prev.filter((r) => r.id !== requestId), nextReceipt].slice(-20);
          receiptsMemoryCache.set(receiptThreadKey, updated);
          return updated;
        });
      }
      return res;
    },
    [chat, receiptThreadKey],
  );

  const handleStop = useCallback(() => {
    void chat.stop();
  }, [chat]);

  const starters = useMemo(
    () => [
      {
        label: t("chipOverview"),
        icon: "Globe",
        prompt:
          "Call personal_bot_overview and give me a crisp Markdown overview grouped by host covering all active workspaces, running workers, and pending approvals.",
      },
      {
        label: t("chipCleanup"),
        icon: "Trash2",
        prompt:
          "Call personal_bot_overview({ includeLastReply: true }) to read the actual last messages of all non-running Agent Tabs and Workspaces across all hosts (never judge from title or idle time alone). Flag any tab waiting for my reply so we keep it, and list safe Agent Tab vs. Workspace cleanup candidates for me to choose.",
      },
      {
        label: t("chipWorkers"),
        icon: "Rocket",
        prompt:
          "Inspect my hosts and projects with personal_bot_overview first, then ask me which project/workspace and task you should dispatch a worker agent to.",
      },
    ],
    [t],
  );

  const composerElement = (
    <View style={{ width: "100%" }}>
      {hasMessages ? (
        <LiveWorkerStrip
          workers={dispatchedWorkers}
          theme={theme}
          t={t as unknown as (key: string) => string}
          onOpenWorker={onOpenWorker}
        />
      ) : null}

      <QueuedMessagesStrip
        items={queuedItems}
        pausedOnError={queuePausedOnError}
        theme={theme}
        t={t as unknown as (key: string) => string}
        onSteer={steerQueuedItem}
        onEdit={editQueuedItem}
        onRemove={removeQueuedItem}
        onResume={() => {
          setQueuePausedOnError(false);
          const first = queuedItems[0];
          if (first) steerQueuedItem(first.id);
        }}
      />

      {failedSend ? (
        <View
          style={{
            marginBottom: 8,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface1,
            paddingHorizontal: 11,
            paddingVertical: 8,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ color: theme.colors.statusDanger, fontSize: 11.5, fontWeight: "600" }}>
              {t("sendFailedBanner")} · {failedSend.error}
            </Text>
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
            >
              {failedSend.text}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {onRetryFailedSend ? (
              <Pressable
                onPress={onRetryFailedSend}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent,
                })}
              >
                <Text style={{ color: theme.colors.accentForeground, fontSize: 11.5, fontWeight: "600" }}>
                  {t("retrySendAction")}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => {
                pushComposerInsert(failedSend.text, "replace");
                onDismissFailedSend?.();
              }}
              style={({ pressed }) => ({
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
              })}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 11.5 }}>
                {t("editFailedAction")}
              </Text>
            </Pressable>
            {onDismissFailedSend ? (
              <Pressable onPress={onDismissFailedSend} style={{ padding: 3 }}>
                <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {replyQuote ? (
        <View
          style={{
            marginBottom: 8,
            borderRadius: 10,
            borderLeftWidth: 3,
            borderLeftColor: theme.colors.accent,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            paddingHorizontal: 10,
            paddingVertical: 6,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
              {t("replyingToLabel")}
            </Text>
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
            >
              {replyQuote.preview}
            </Text>
          </View>
          <Pressable
            onPress={() => setReplyQuote(null)}
            style={({ pressed }) => ({
              padding: 4,
              borderRadius: 6,
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      <BotComposer
        theme={theme}
        typography={typography}
        compact={compact}
        botHostId={botHostId}
        hasMessages={hasMessages}
        isRunning={isRunning}
        busy={busy}
        activeProvider={activeProvider}
        currentModelSpec={currentModelSpec}
        currentModelLabel={currentModelLabel}
        currentThinkingId={currentThinkingId}
        currentThinkingLabel={currentThinkingLabel}
        thinkingOptions={thinkingOptions}
        hostModels={hostModels}
        sentHistory={sentHistory}
        replyQuote={replyQuote}
        insertRequest={effectiveInsert}
        hasQueuedItems={queuedItems.length > 0}
        onClearReplyQuote={() => setReplyQuote(null)}
        onSend={onSend}
        onQueue={enqueueFollowUp}
        onSteerFirstQueued={steerFirstQueued}
        onStop={handleStop}
        onSelectModel={onSelectModel}
        onSelectThinking={onSelectThinking}
      />
    </View>
  );

  if (!hasMessages && !isHydrating) {
    return (
      <View
        ref={containerRef}
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingHorizontal: compact ? 16 : 32,
          paddingTop: compact ? 54 : 60,
          paddingBottom: keyboardOverlap > 0 ? keyboardOverlap + 12 : compact ? 20 : 40,
        }}
      >
        <View style={{ width: "100%", maxWidth: 680, gap: 22 }}>
          <View style={{ alignItems: "center", gap: 8 }}>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: compact ? 22 : 26,
                fontWeight: "600",
                letterSpacing: -0.3,
              }}
            >
              {botName}
            </Text>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                justifyContent: "center",
                gap: 10,
              }}
            >
              {hosts.map((h) => (
                <View
                  key={h.serverId}
                  style={{ flexDirection: "row", alignItems: "center", gap: 5 }}
                >
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 999,
                      backgroundColor:
                        h.status === "online"
                          ? theme.colors.statusSuccess
                          : theme.colors.foregroundMuted,
                    }}
                  />
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {h.label}
                  </Text>
                </View>
              ))}
            </View>
          </View>

          {composerElement}

          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              justifyContent: "center",
              gap: 8,
            }}
          >
            {starters.map((s) => (
              <Pressable
                key={s.label}
                disabled={busy}
                onPress={() => onSend(s.prompt)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Icon name={s.icon} size={13} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
                  {s.label}
                </Text>
              </Pressable>
            ))}
          </View>

          {dispatchedWorkers.length > 0 ? (
            <View style={{ gap: 6, paddingTop: 6 }}>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11.5,
                  textAlign: "center",
                }}
              >
                {t("activeTasksPill")} · {dispatchedWorkers.length}
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  justifyContent: "center",
                  gap: 6,
                }}
              >
                {dispatchedWorkers.slice(0, 4).map((w) => (
                  <Pressable
                    key={`${w.hostId}:${w.agentId}`}
                    onPress={() => onOpenWorker(w.hostId, w.agentId)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 999,
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                    })}
                  >
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 999,
                        backgroundColor: resolveStatusColor(w.status, theme.colors),
                      }}
                    />
                    <Text
                      style={{ color: theme.colors.foreground, fontSize: 12 }}
                      numberOfLines={1}
                    >
                      {w.taskTitle}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                      {w.hostLabel} · {w.workspaceName}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      </View>
    );
  }

  return (
    <View
      ref={containerRef}
      style={{
        flex: 1,
        paddingBottom: keyboardOverlap,
      }}
    >
      <ScrollView
        ref={scrollRef as never}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={120}
        onScroll={handleScroll as never}
        onContentSizeChange={handleContentSizeChange}
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: compact ? 14 : 28,
          paddingTop: compact ? 54 : 60,
          paddingBottom: 24,
          alignItems: "center",
        }}
      >
        <View style={{ width: "100%", maxWidth: typography.contentMaxWidth, gap: 14 }}>
          {isHydrating && !hasMessages ? (
            <View
              style={{
                paddingVertical: 48,
                alignItems: "center",
                justifyContent: "center",
                gap: 10,
              }}
            >
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
                {t("loadingChatHint")}
              </Text>
            </View>
          ) : null}
          {blocks.map((block) => {
            if (block.kind === "user") {
              return (
                <UserMessageBlock
                  key={block.key}
                  text={block.text}
                  theme={theme}
                  typography={typography}
                  t={t}
                  compact={compact}
                />
              );
            }
            if (block.kind === "assistant") {
              return (
                <AssistantMessageBlock
                  key={block.key}
                  text={block.text}
                  theme={theme}
                  typography={typography}
                  t={t}
                  compact={compact}
                  entityIndex={entityIndex}
                  onOpenAgent={onOpenWorker}
                  onOpenWorkspace={onOpenWorkspace}
                  onOpenFile={onOpenFile}
                  onReply={setReplyQuote}
                />
              );
            }
            if (block.kind === "reasoning") {
              return (
                <PrismReasoningBlock
                  key={block.key}
                  text={block.text}
                  isStreaming={isRunning && block.isLast}
                  theme={theme}
                  t={t}
                />
              );
            }
            if (block.kind === "tool_group") {
              return (
                <PrismToolGroupBlock
                  key={block.key}
                  items={block.items}
                  theme={theme}
                  t={t}
                />
              );
            }
            return (
              <LiveDispatchCardBlock
                key={block.key}
                data={block.data}
                botHostId={botHostId}
                theme={theme}
                t={t}
                onOpenWorker={onOpenWorker}
              />
            );
          })}

          {pendingUserText &&
          !chat.entries.some(
            (e) =>
              e.item.type === "user_message" &&
              "text" in e.item &&
              e.item.text === pendingUserText,
          ) ? (
            <UserMessageBlock
              text={pendingUserText}
              theme={theme}
              typography={typography}
              t={t}
              compact={compact}
              pending
            />
          ) : null}

          {isRunning || pendingUserText ? (
            <View
              testID="op-thinking-streaming"
              style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingTop: 2 }}
            >
              <PaseoButterflyIcon size={14.5} flapping color={theme.colors.accent} />
              <Text
                testID="op-thinking-line"
                style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}
              >
                {t("thinkingLabel")}
              </Text>
            </View>
          ) : null}

          {chat.error ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12.5 }}>
              {chat.error}
            </Text>
          ) : null}

          {pendingPermissions.map((perm) => (
            <PermissionRequestCard
              key={perm.id}
              perm={perm as unknown as PendingPermissionLike}
              theme={theme}
              t={t as unknown as (key: string) => string}
              onRespond={(reqId, resp) =>
                handleRespondPermissionWithReceipt(
                  perm as unknown as PendingPermissionLike,
                  reqId,
                  resp,
                )
              }
            />
          ))}

          <AnsweredReceiptsRow
            receipts={receipts}
            theme={theme}
            t={t as unknown as (key: string) => string}
          />
        </View>
      </ScrollView>

      {/* Pinned bottom composer */}
      <View
        style={{
          paddingHorizontal: compact ? 14 : 28,
          paddingTop: 8,
          paddingBottom: keyboardOverlap > 0 ? 8 : compact ? 14 : 18,
          alignItems: "center",
          zIndex: 30,
          overflow: "visible",
        }}
      >
        <View style={{ width: "100%", maxWidth: typography.contentMaxWidth }}>{composerElement}</View>
      </View>
    </View>
  );
}
