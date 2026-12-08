import { type PluginScreenProps, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ProviderIcon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Animated, Easing, Keyboard, Platform, Pressable, Text, View } from "react-native";
import {
  type DispatchCardData,
  type HubHostItem,
  type HubWorkerItem,
} from "../shared/contracts";
import { formatStatusLabel, resolveStatusColor } from "./dispatch-card";
import {
  PermissionRequestCard,
  type PendingPermissionLike,
} from "./question-permission-card";
import { useLiveWorkerStatus } from "./live-worker-status";
import {
  type ActivityStepItem,
  type ActivityToolCallItem,
  buildChatFeedBlocks,
  type ChatFeedBlock,
  extractToolDetailText,
  extractToolInlinePreview,
  formatActivitySummaryLabel,
  normalizeToolName,
  summarizeActivitySteps,
} from "../shared/activity-summary";
import {
  type ParsedFileUrlTarget,
  parseSystemWakeBanner,
  stripMarkdownForPreview,
} from "../shared/markdown-parser";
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
import { PASEO_BUTTERFLY_ICON } from "./butterfly-icon";
import { messages } from "./translations";
import { type PaseoTypography, usePaseoTypography } from "./typography";
import type { BotChatEntry, BotChatState, BotPermissionResponse } from "./use-bot-chat";
import {
  ensureWebButterflyStyles,
  ensureWebChatPolishStyles,
  readBotDraft,
  subscribeWebImeComposition,
  writeBotDraft,
} from "./web";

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

function formatToolDisplay(
  rawName: string,
  detail: unknown,
  t: TranslateFn,
): { label: string; icon: string } {
  const detailType =
    detail && typeof detail === "object" && !Array.isArray(detail) && typeof (detail as Record<string, unknown>).type === "string"
      ? String((detail as Record<string, unknown>).type).toLowerCase()
      : "";
  const name = normalizeToolName(rawName);
  const lower = name.trim().toLowerCase();

  if (detailType === "shell" || lower === "bash" || lower === "shell" || lower === "run_command") {
    return { label: "Shell", icon: "SquareTerminal" };
  }
  if (detailType === "edit" || lower === "edit" || lower === "edit_file") {
    return { label: "Edit", icon: "Pencil" };
  }
  if (detailType === "write" || lower === "write" || lower === "write_file") {
    return { label: "Write", icon: "Pencil" };
  }
  if (detailType === "read" || lower === "read" || lower === "read_file") {
    return { label: "Read", icon: "FileText" };
  }
  if (detailType === "search" || lower === "search" || lower === "grep" || lower === "glob") {
    return { label: "Search", icon: "Search" };
  }
  if (detailType === "fetch" || lower === "web_fetch") {
    return { label: "Fetch", icon: "Globe" };
  }

  switch (name) {
    case "personal_bot_overview":
      return { label: t("toolInspectOverview"), icon: "Globe" };
    case "personal_bot_dispatch":
      return { label: t("toolDispatchWorker"), icon: "Rocket" };
    case "personal_bot_inspect_worker":
      return { label: t("toolInspectWorker"), icon: "Search" };
    case "personal_bot_message_worker":
      return { label: t("toolMessageWorker"), icon: "MessageSquare" };
    case "personal_bot_approve_worker":
      return { label: t("toolApproveWorker"), icon: "ShieldCheck" };
    case "personal_bot_archive_agent":
      return { label: t("toolArchiveAgent"), icon: "Archive" };
    case "personal_bot_archive_workspace":
      return { label: t("toolArchiveWorkspace"), icon: "Trash2" };
    case "personal_bot_projects_read":
      return { label: t("toolProjectsRead"), icon: "FolderKanban" };
    case "personal_bot_projects_update":
      return { label: t("toolProjectsUpdate"), icon: "FolderKanban" };
    case "personal_bot_memory_read":
      return { label: t("toolMemoryRead"), icon: "BookOpen" };
    case "personal_bot_memory_update":
      return { label: t("toolMemoryUpdate"), icon: "Bookmark" };
    case "codemode":
      return { label: "Codemode", icon: "Wrench" };
    default:
      return { label: name, icon: "Wrench" };
  }
}

/**
 * Obsidian Prism–native Thinking block:
 * - Reuses Prism's exact testIDs ("op-thinking-streaming" / "op-thinking-done",
 *   "op-thinking-line", "op-thinking-label") so Prism's left-to-right shimmer
 *   sweep automatically activates during streaming.
 */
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

/**
 * Native Paseo–style borderless single tool call row:
 * Renders "[Icon] Title  inline-argument-preview" with zero box chrome; tapping
 * expands an indented muted detail view when command/input/output/error exist.
 */
const NativeToolCallRow = memo(function NativeToolCallRow({
  item,
  theme,
  t,
}: {
  item: ActivityToolCallItem;
  theme: PluginTheme;
  t: TranslateFn;
}) {
  const [expanded, setExpanded] = useState(false);
  const disp = formatToolDisplay(item.name, item.detail, t);
  const preview = useMemo(
    () => extractToolInlinePreview(item.name, item.detail),
    [item.detail, item.name],
  );
  const detailText = useMemo(
    () => (expanded ? extractToolDetailText(item.detail, item.error) : ""),
    [expanded, item.detail, item.error],
  );
  const hasDetail = Boolean(item.detail || item.error);
  const itemRunning = item.status === "running";
  const itemError = item.status === "failed" || item.status === "canceled";

  return (
    <View
      testID={itemRunning ? "op-thinking-streaming" : undefined}
      style={{ alignSelf: "stretch", gap: 4 }}
    >
      <Pressable
        disabled={!hasDetail}
        onPress={() => setExpanded((v) => !v)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingVertical: 2.5,
          opacity: pressed && hasDetail ? 0.65 : itemRunning ? 0.94 : 0.72,
        })}
      >
        <View
          style={{
            width: 15,
            height: 15,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon
            name={itemError ? "AlertCircle" : disp.icon}
            size={13.5}
            color={
              itemRunning
                ? theme.colors.accent
                : itemError
                  ? theme.colors.statusDanger
                  : theme.colors.foregroundMuted
            }
          />
        </View>
        <Text
          testID={itemRunning ? "op-thinking-line" : undefined}
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 13,
            lineHeight: 19,
            color: itemError ? theme.colors.statusDanger : theme.colors.foregroundMuted,
          }}
        >
          <Text style={{ fontWeight: "500" }}>{disp.label}</Text>
          {preview ? <Text style={{ opacity: 0.78 }}>{`  ${preview}`}</Text> : null}
        </Text>
      </Pressable>

      {expanded && detailText ? (
        <View
          style={{
            marginLeft: 7,
            paddingLeft: 12,
            borderLeftWidth: 1.5,
            borderLeftColor: itemError ? theme.colors.statusDanger : theme.colors.border,
          }}
        >
          <Text
            selectable
            style={{
              color: itemError ? theme.colors.statusDanger : theme.colors.foregroundMuted,
              fontSize: 12,
              lineHeight: 18,
              opacity: 0.84,
            }}
          >
            {detailText}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

/**
 * Native Paseo–style unified activity group (reasoning + tool calls):
 * - Single lone reasoning step -> renders directly as borderless "🦋 思考过程 ..."
 * - Active / running turn -> renders borderless live rows inline ("🦋 思考过程", "🔧 Codemode", "✏️ Edit ...", ">_ Shell ...")
 * - Completed / sealed turn -> collapses into one borderless Paseo summary line
 *   ("[ListEnd] 编辑了 1 个文件，运行了 1 个命令，并使用了 1 个其他工具"), clickable to expand inline.
 */
const NativeActivityGroupBlock = memo(function NativeActivityGroupBlock({
  items,
  sealed,
  isRunning,
  isTail,
  theme,
  t,
}: {
  items: ActivityStepItem[];
  sealed: boolean;
  isRunning: boolean;
  isTail: boolean;
  theme: PluginTheme;
  t: TranslateFn;
}) {
  const [userExpanded, setUserExpanded] = useState(false);

  const summary = useMemo(() => summarizeActivitySteps(items), [items]);
  const locale = t("activityLocale") === "zh" ? "zh" : "en";
  const summaryLabel = useMemo(
    () => formatActivitySummaryLabel(summary, locale),
    [locale, summary],
  );

  // A lone reasoning step without any tool calls stays a single clean butterfly line
  if (items.length === 1 && items[0]!.kind === "reasoning") {
    return (
      <PrismReasoningBlock
        text={items[0]!.text}
        isStreaming={isRunning && isTail && !sealed}
        theme={theme}
        t={t}
      />
    );
  }

  const isSealed = sealed || (!isRunning && !summary.hasRunning);

  // While actively streaming/executing, show every reasoning & tool row borderless inline
  if (!isSealed) {
    return (
      <View style={{ alignSelf: "stretch", gap: 6 }}>
        {items.map((step, idx) =>
          step.kind === "reasoning" ? (
            <PrismReasoningBlock
              key={step.key}
              text={step.text}
              isStreaming={isRunning && isTail && idx === items.length - 1}
              theme={theme}
              t={t}
            />
          ) : (
            <NativeToolCallRow key={step.key} item={step} theme={theme} t={t} />
          ),
        )}
      </View>
    );
  }

  // Completed activity: single borderless native summary row, expandable with IndentRail
  return (
    <View testID="tool-call-group" style={{ alignSelf: "stretch", gap: 6 }}>
      <Pressable
        onPress={() => setUserExpanded((v) => !v)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingVertical: 2.5,
          opacity: pressed ? 0.55 : 0.72,
        })}
      >
        <View
          style={{
            width: 15,
            height: 15,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon
            name={userExpanded ? "ChevronDown" : summary.hasError ? "AlertCircle" : "ListEnd"}
            size={14}
            color={summary.hasError ? theme.colors.statusDanger : theme.colors.foregroundMuted}
          />
        </View>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 13,
            lineHeight: 19,
            color: summary.hasError ? theme.colors.statusDanger : theme.colors.foregroundMuted,
          }}
        >
          {summaryLabel}
        </Text>
      </Pressable>

      {userExpanded ? (
        <View
          style={{
            marginLeft: 7,
            paddingLeft: 12,
            borderLeftWidth: 1,
            borderLeftColor: theme.colors.border,
            gap: 5,
          }}
        >
          {items.map((step) =>
            step.kind === "reasoning" ? (
              <PrismReasoningBlock
                key={step.key}
                text={step.text}
                isStreaming={false}
                theme={theme}
                t={t}
              />
            ) : (
              <NativeToolCallRow key={step.key} item={step} theme={theme} t={t} />
            ),
          )}
        </View>
      ) : null}
    </View>
  );
});

/**
 * Live-updating inline DispatchCard: subscribes to the worker's real-time status
 * across local & remote hosts so historical cards update in-place to "已完成".
 */
/**
 * Whisper-quiet message footer shared by User Q&A replies and Chief-of-Staff Briefing cards:
 * - On desktop web (@media hover: hover): invisible at rest, fades in on hover so
 *   the timeline stays completely free of permanent bottom-left micro-text clutter.
 * - Keeps itself visible automatically whenever tool details are expanded or an error occurred.
 */
const MessageQuietFooter = memo(function MessageQuietFooter({
  activity,
  text,
  theme,
  t,
  compact = false,
  onReply,
}: {
  activity?: ActivityStepItem[];
  text?: string;
  theme: PluginTheme;
  t: TranslateFn;
  compact?: boolean;
  onReply?: (quote: ReplyQuoteTarget) => void;
}) {
  const [activityExpanded, setActivityExpanded] = useState(false);
  const hasActivity = Boolean(activity && activity.length > 0);
  const summary = useMemo(
    () => (activity && activity.length > 0 ? summarizeActivitySteps(activity) : null),
    [activity],
  );
  const locale = t("activityLocale") === "zh" ? "zh" : "en";
  const activityLabel = useMemo(
    () => (summary ? formatActivitySummaryLabel(summary, locale) : ""),
    [locale, summary],
  );
  const canReply = Boolean(onReply && text && text.trim().length > 0);

  if (!hasActivity && !canReply) return null;

  const isLoneReasoning =
    activity !== undefined && activity.length === 1 && activity[0]!.kind === "reasoning";
  const keepVisible = activityExpanded || Boolean(summary?.hasError);

  return (
    <View style={{ alignSelf: "stretch", gap: 6 }}>
      <View
        testID={keepVisible ? "pb-msg-actions-open" : "pb-msg-actions"}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: compact ? "flex-end" : "flex-start",
          gap: 12,
          paddingTop: 2,
          opacity: compact && !keepVisible ? 0.56 : 1,
        }}
      >
        {hasActivity && summary ? (
          <Pressable
            onPress={() => setActivityExpanded((v) => !v)}
            hitSlop={4}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingVertical: 2,
              opacity: pressed ? 1 : summary.hasError ? 0.92 : 0.68,
            })}
          >
            {activityExpanded ? (
              <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
            ) : isLoneReasoning ? (
              <PaseoButterflyIcon size={12.5} flapping={false} color={theme.colors.foregroundMuted} />
            ) : (
              <Icon
                name={summary.hasError ? "AlertCircle" : "ListEnd"}
                size={12.5}
                color={summary.hasError ? theme.colors.statusDanger : theme.colors.foregroundMuted}
              />
            )}
            <Text
              numberOfLines={1}
              style={{
                color: summary.hasError ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                fontSize: 11.5,
              }}
            >
              {activityLabel}
            </Text>
          </Pressable>
        ) : null}

        {canReply && onReply && text ? (
          <Pressable
            onPress={() =>
              onReply({
                role: "assistant",
                preview: text.replace(/\s+/g, " ").trim().slice(0, 140),
              })
            }
            hitSlop={4}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingVertical: 2,
              opacity: pressed ? 1 : 0.68,
            })}
          >
            <Icon name="CornerUpLeft" size={11.5} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
              {t("replyAction")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {activityExpanded && activity && activity.length > 0 ? (
        <View
          style={{
            marginLeft: 6,
            paddingLeft: 12,
            borderLeftWidth: 1,
            borderLeftColor: theme.colors.border,
            gap: 5,
          }}
        >
          {activity.map((step) =>
            step.kind === "reasoning" ? (
              <PrismReasoningBlock
                key={step.key}
                text={step.text}
                isStreaming={false}
                theme={theme}
                t={t}
              />
            ) : (
              <NativeToolCallRow key={step.key} item={step} theme={theme} t={t} />
            ),
          )}
        </View>
      ) : null}
    </View>
  );
});

/**
 * Sleek compact task receipt for standalone worker dispatches (when Bot launches
 * a worker during Q&A without an auto-report briefing attached yet).
 */
const CompactDispatchRow = memo(function CompactDispatchRow({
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
  const location = data.hostLabel
    ? `${data.hostLabel} / ${data.workspaceName}`
    : data.workspaceName;

  return (
    <Pressable
      onPress={() => onOpenWorker(targetHostId, data.agentId)}
      style={({ pressed }) => ({
        width: "100%",
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
        paddingHorizontal: 12,
        paddingVertical: 9,
      })}
    >
      <View
        style={{
          width: 7,
          height: 7,
          borderRadius: 999,
          backgroundColor: statusColor,
          flexShrink: 0,
        }}
      />
      <View style={{ flexShrink: 0 }}>
        {data.provider && ProviderIcon ? (
          <ProviderIcon
            provider={data.provider.split("/")[0] || data.provider}
            hostId={targetHostId}
            size={13.5}
            color={theme.colors.foregroundMuted}
          />
        ) : (
          <Icon icon={PASEO_BUTTERFLY_ICON} size={13.5} color={theme.colors.foregroundMuted} />
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}
        >
          {data.taskTitle}
        </Text>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}
        >
          {`${formatStatusLabel(liveStatus, t)} · ${location}`}
        </Text>
      </View>
      <Icon name="ArrowUpRight" size={14} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
});

/**
 * Clickable 1-line provenance header inside a unified Chief-of-Staff Briefing card.
 */
const BriefingSourceRow = memo(function BriefingSourceRow({
  data,
  botHostId,
  theme,
  t,
  compact,
  onOpenWorker,
}: {
  data: DispatchCardData;
  botHostId: string;
  theme: PluginTheme;
  t: TranslateFn;
  compact: boolean;
  onOpenWorker: (hostId: string, agentId: string) => void;
}) {
  const targetHostId = data.hostId || botHostId;
  const liveStatus = useLiveWorkerStatus(targetHostId, data.agentId, data.status);
  const statusColor = resolveStatusColor(liveStatus, theme.colors);
  const location = data.hostLabel
    ? `${data.hostLabel} · ${data.workspaceName}`
    : data.workspaceName;

  return (
    <Pressable
      onPress={() => onOpenWorker(targetHostId, data.agentId)}
      style={({ pressed }) => ({
        flexDirection: compact ? "column" : "row",
        alignItems: compact ? "stretch" : "center",
        gap: compact ? 3 : 8,
        paddingVertical: 2,
        opacity: pressed ? 0.65 : 1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
        <View
          style={{
            width: 6.5,
            height: 6.5,
            borderRadius: 999,
            backgroundColor: statusColor,
            flexShrink: 0,
          }}
        />
        <Text
          numberOfLines={1}
          style={{
            color: statusColor,
            fontSize: 11.5,
            fontWeight: "600",
            flexShrink: 0,
          }}
        >
          {formatStatusLabel(liveStatus, t)}
        </Text>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            color: theme.colors.foreground,
            fontSize: 12.5,
            fontWeight: "600",
            flex: 1,
            minWidth: 0,
          }}
        >
          {data.taskTitle}
        </Text>
        {compact ? (
          <Icon name="ArrowUpRight" size={13} color={theme.colors.foregroundMuted} />
        ) : null}
      </View>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          flexShrink: 0,
          paddingLeft: compact ? 13 : 0,
        }}
      >
        {data.provider && ProviderIcon ? (
          <ProviderIcon
            provider={data.provider.split("/")[0] || data.provider}
            hostId={targetHostId}
            size={11.5}
            color={theme.colors.foregroundMuted}
          />
        ) : null}
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 11.5,
            maxWidth: compact ? undefined : 220,
          }}
        >
          {location}
        </Text>
        {!compact ? (
          <Icon name="ArrowUpRight" size={12.5} color={theme.colors.foregroundMuted} />
        ) : null}
      </View>
    </Pressable>
  );
});

/**
 * Unified Chief-of-Staff Briefing Card:
 * Inverts the old broken hierarchy so Bot's synthesized briefing is the focal point
 * inside a calm elevated card, while the triggering worker event / heartbeat / routine
 * sits quietly in a clickable 1-line provenance header strip above it.
 */
const BriefingCardBlock = memo(function BriefingCardBlock({
  block,
  botHostId,
  isRunning,
  isTail,
  theme,
  typography,
  t,
  compact,
  entityIndex,
  onOpenWorker,
  onOpenWorkspace,
  onOpenFile,
  onReply,
}: {
  block: Extract<ChatFeedBlock, { kind: "briefing" }>;
  botHostId: string;
  isRunning: boolean;
  isTail: boolean;
  theme: PluginTheme;
  typography: PaseoTypography;
  t: TranslateFn;
  compact: boolean;
  entityIndex?: MarkdownEntityIndex;
  onOpenWorker: (hostId: string, agentId: string) => void;
  onOpenWorkspace?: (hostId: string, workspaceId: string) => void;
  onOpenFile?: (target: ParsedFileUrlTarget) => void;
  onReply?: (quote: ReplyQuoteTarget) => void;
}) {
  const { sources, wakeBanner, activity, activitySealed, assistantText } = block;
  const activitySummary = useMemo(() => summarizeActivitySteps(activity), [activity]);
  const isActivelyWorking =
    !activitySealed && isTail && (isRunning || activitySummary.hasRunning);
  const fallbackSnippet =
    !assistantText && !isActivelyWorking && sources[0]?.summary
      ? stripMarkdownForPreview(sources[0].summary)
      : "";

  const bannerLabel =
    wakeBanner.kind === "sync"
      ? t("autoSyncBannerLabel")
      : wakeBanner.kind === "heartbeat"
        ? t("autoHeartbeatBannerLabel")
        : wakeBanner.kind === "routine"
          ? t("autoRoutineBannerLabel")
          : t("autoWakeBannerLabel");
  const bannerIcon =
    wakeBanner.kind === "sync"
      ? ("RefreshCw" as const)
      : wakeBanner.kind === "heartbeat"
        ? ("Activity" as const)
        : wakeBanner.kind === "routine"
          ? ("Clock" as const)
          : ("Bell" as const);

  return (
    <View
      testID="pb-msg-turn"
      style={{
        alignSelf: "stretch",
        width: "100%",
        borderRadius: 16,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
      }}
    >
      {/* Quiet provenance header strip (worker link(s) or heartbeat/routine badge) */}
      <View
        style={{
          paddingHorizontal: 14,
          paddingVertical: 9,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          gap: 5,
        }}
      >
        {sources.length > 0 ? (
          sources.map((src, idx) => (
            <BriefingSourceRow
              key={`${src.agentId}-${idx}`}
              data={src}
              botHostId={botHostId}
              theme={theme}
              t={t}
              compact={compact}
              onOpenWorker={onOpenWorker}
            />
          ))
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
            <Icon name={bannerIcon} size={13} color={theme.colors.accent} />
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foreground,
                fontSize: 12,
                fontWeight: "600",
                flexShrink: 0,
              }}
            >
              {bannerLabel}
            </Text>
            {wakeBanner.summary ? (
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 12,
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {`· ${wakeBanner.summary}`}
              </Text>
            ) : null}
          </View>
        )}
      </View>

      {/* Briefing body — the unmistakable focal point */}
      <View
        style={{
          paddingHorizontal: compact ? 14 : 16,
          paddingTop: 13,
          paddingBottom: 11,
          gap: 8,
        }}
      >
        {assistantText ? (
          <MarkdownView
            text={assistantText}
            theme={theme}
            typography={typography}
            entityIndex={entityIndex}
            onOpenAgent={onOpenWorker}
            onOpenWorkspace={onOpenWorkspace}
            onOpenFile={onOpenFile}
          />
        ) : isActivelyWorking && activity.length > 0 ? (
          <View style={{ alignSelf: "stretch", gap: 6 }}>
            {activity.map((step, idx) =>
              step.kind === "reasoning" ? (
                <PrismReasoningBlock
                  key={step.key}
                  text={step.text}
                  isStreaming={isRunning && isTail && idx === activity.length - 1}
                  theme={theme}
                  t={t}
                />
              ) : (
                <NativeToolCallRow key={step.key} item={step} theme={theme} t={t} />
              ),
            )}
          </View>
        ) : fallbackSnippet ? (
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: typography.sm,
              lineHeight: Math.round(typography.sm * 1.5),
            }}
            numberOfLines={4}
          >
            {fallbackSnippet}
          </Text>
        ) : isRunning && isTail ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingVertical: 2 }}>
            <PaseoButterflyIcon size={14} flapping color={theme.colors.accent} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
              {t("thinkingLabel")}
            </Text>
          </View>
        ) : null}

        {isActivelyWorking && assistantText && activity.length > 0 ? (
          <NativeActivityGroupBlock
            items={activity}
            sealed={false}
            isRunning={isRunning}
            isTail={isTail}
            theme={theme}
            t={t}
          />
        ) : (
          <MessageQuietFooter
            activity={activity.length > 0 ? activity : undefined}
            text={assistantText}
            theme={theme}
            t={t}
            compact={compact}
            onReply={onReply}
          />
        )}
      </View>
    </View>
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
  activity,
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
  activity?: ActivityStepItem[];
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
      testID="pb-msg-turn"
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
      <MessageQuietFooter
        activity={activity}
        text={text}
        theme={theme}
        t={t}
        compact={compact}
        onReply={onReply}
      />
    </View>
  );
});

function groupTimelineEntries(entries: BotChatEntry[]): ChatFeedBlock[] {
  return buildChatFeedBlocks(
    entries.map((entry) => ({
      seqStart: entry.seqStart,
      item: entry.item as Record<string, unknown>,
    })),
  );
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

  useEffect(() => {
    ensureWebChatPolishStyles();
  }, []);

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
          {blocks.map((block, blockIdx) => {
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
                  activity={block.activity}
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
            if (block.kind === "briefing") {
              return (
                <BriefingCardBlock
                  key={block.key}
                  block={block}
                  botHostId={botHostId}
                  isRunning={isRunning}
                  isTail={blockIdx === blocks.length - 1}
                  theme={theme}
                  typography={typography}
                  t={t}
                  compact={compact}
                  entityIndex={entityIndex}
                  onOpenWorker={onOpenWorker}
                  onOpenWorkspace={onOpenWorkspace}
                  onOpenFile={onOpenFile}
                  onReply={setReplyQuote}
                />
              );
            }
            if (block.kind === "activity_group") {
              return (
                <NativeActivityGroupBlock
                  key={block.key}
                  items={block.items}
                  sealed={block.sealed}
                  isRunning={isRunning}
                  isTail={blockIdx === blocks.length - 1}
                  theme={theme}
                  t={t}
                />
              );
            }
            return (
              <CompactDispatchRow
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
