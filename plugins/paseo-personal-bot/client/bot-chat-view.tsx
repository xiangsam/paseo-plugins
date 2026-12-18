import { type PluginScreenProps, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ProviderIcon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  type ComponentProps,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActivityIndicator, Animated, Easing, Image, Keyboard, Platform, Pressable, Text, type TextInput as NativeTextInput, View } from "react-native";
import {
  type BotChatThread,
  type BotResolvedDecisionRule,
  type DispatchCardData,
  type HubHostItem,
  type HubWorkerItem,
  type PersistedMessageImagesEntry,
} from "../shared/contracts";
import { formatStatusLabel, resolveStatusColor } from "./dispatch-card";
import {
  ContextRingIcon,
  ContextUsagePopoverContent,
  formatContextShortLabel,
  formatContextSummaryLine,
  mergeLiveContextUsage,
  resolveContextColor,
  type ThreadContextOverviewItem,
} from "./context-meter";
import {
  PermissionRequestCard,
  type PendingPermissionLike,
} from "./question-permission-card";
import { useLiveWorkerStatus, useWorkerPendingPermissions } from "./live-worker-status";
import {
  type ActivityStepItem,
  type ActivityToolCallItem,
  buildChatFeedBlocks,
  type ChatFeedBlock,
  extractAttachedFilesFromUserMessage,
  extractToolDetailText,
  extractToolInlinePreview,
  formatActivitySummaryLabel,
  type MergedChatFeedBlock,
  mergeThreadFeedBlocks,
  normalizeToolName,
  resolveUserBlockImages,
  summarizeActivitySteps,
  type ThreadFeedSourceMeta,
  type UserMessageImageRef,
} from "../shared/activity-summary";
import {
  type BrowserFileLike,
  buildComposerAttachmentsPayload,
  type ComposerAttachmentsPayload,
  type DraftFileAttachment,
  type DraftImageAttachment,
  extractFilesFromDataTransfer,
  formatAttachmentSize,
  hasFileDragPayload,
  openWebFilePicker,
  processBrowserFiles,
} from "./composer-attachments";
import { type PendingPreviewImage, UserMessageImageStrip } from "./user-image-strip";
import {
  extractActiveAtMentionQuery,
  formatReplyQuotePreview,
  isDecisionRequestMessage,
  isDecisionResolvedByRules,
  type ParsedFileUrlTarget,
  parseQuotedUserMessage,
  parseSystemWakeBanner,
  shouldFoldSystemWakeIntoDispatch,
  stripInboxFeedContextBlock,
  stripLeadingRouteEchoLine,
  stripMentionRange,
} from "../shared/markdown-parser";
import {
  getNextReceiptExpiryDelayMs,
  pruneExpiredReceipts,
} from "../shared/question-form";
import { reuseStableKeyedItems, structurallyEqual } from "../shared/structural-sharing";
import {
  type AnsweredReceipt,
  AnsweredReceiptsRow,
  LiveWorkerStrip,
  type QueuedFollowUp,
  QueuedMessagesStrip,
} from "./live-worker-strip";
import { type MarkdownEntityIndex, MarkdownView } from "./markdown";
import {
  loadPersistedDecisionRead,
  savePersistedDecisionRead,
  setLiveUnreadDecisionKeys,
} from "./sidebar-sync";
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
import type {
  BotChatEntry,
  BotChatState,
  BotPermissionResponse,
  UnifiedThreadFeedItem,
} from "./use-bot-chat";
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
  attachments?: ComposerAttachmentsPayload;
}

export interface ReplyQuoteTarget {
  role: "user" | "assistant";
  preview: string;
  targetAgentId?: string;
  targetThreadTitle?: string;
  decisionBlockKey?: string;
}

export interface InboxTargetOption {
  agentId: string | null;
  label: string;
  isGeneral: boolean;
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
  activeThread?: BotChatThread | null;
  availableThreads?: readonly BotChatThread[];
  resolvedDecisionRules?: readonly BotResolvedDecisionRule[];
  messageImages?: readonly PersistedMessageImagesEntry[];
  isNewUnlinkedProject?: boolean;
  unifiedSiblingFeeds?: readonly UnifiedThreadFeedItem[];
  configuredProvider: string;
  configuredThinkingOptionId: string;
  pendingUserText: string | null;
  pendingUserImages?: readonly PendingPreviewImage[] | null;
  pendingUserTargetId?: string | null;
  hosts: HubHostItem[];
  dispatchedWorkers: HubWorkerItem[];
  chat: BotChatState;
  hasOlderHistory?: boolean;
  loadingOlderHistory?: boolean;
  hasLoadedOlderHistory?: boolean;
  onLoadOlderHistory?: () => Promise<number>;
  busy: boolean;
  onSend: (
    text: string,
    targetAgentId?: string | null,
    attachments?: ComposerAttachmentsPayload,
  ) => Promise<boolean> | boolean | void;
  onSelectThread?: (agentId: string) => void;
  onRespondPermissionForAgent?: (
    agentId: string,
    requestId: string,
    response: boolean | BotPermissionResponse,
  ) => Promise<{ ok: boolean; error?: string }>;
  onStopAgent?: (agentId: string) => Promise<void>;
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
  onWorkerPermissionResponded?: () => void;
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
    case "personal_bot_notify_user":
      return { label: t("toolNotifyUser"), icon: "Bell" };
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
 * Slim 1-line clickable worker event bar (marks a worker dispatch or auto-report
 * cleanly without boxing the reply or competing with Bot's message).
 */
const CompactDispatchRow = memo(function CompactDispatchRow({
  data,
  wakeKind,
  botHostId,
  theme,
  t,
  compact = false,
  onOpenWorker,
}: {
  data: DispatchCardData;
  wakeKind?: "worker" | "sync";
  botHostId: string;
  theme: PluginTheme;
  t: TranslateFn;
  compact?: boolean;
  onOpenWorker: (hostId: string, agentId: string) => void;
}) {
  const targetHostId = data.hostId || botHostId;
  const liveStatus = useLiveWorkerStatus(targetHostId, data.agentId, data.status);
  const statusColor = resolveStatusColor(liveStatus, theme.colors);
  const location = data.hostLabel
    ? `${data.hostLabel} · ${data.workspaceName}`
    : data.workspaceName;
  const providerSpec = data.provider?.trim() ?? "";
  const slashIdx = providerSpec.indexOf("/");
  const modelPart = slashIdx > 0 ? providerSpec.slice(slashIdx + 1) : "";
  const shortModel = modelPart ? formatShortModelLabel(providerSpec.slice(0, slashIdx), modelPart) : "";
  const modelBadge = [shortModel, data.thinkingOptionId?.trim()].filter(Boolean).join(" · ");

  return (
    <Pressable
      onPress={() => onOpenWorker(targetHostId, data.agentId)}
      style={({ pressed }) => ({
        width: "100%",
        marginTop: wakeKind ? 4 : 0,
        flexDirection: compact ? "column" : "row",
        alignItems: compact ? "flex-start" : "center",
        justifyContent: "space-between",
        gap: compact ? 4 : 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
        paddingHorizontal: 11,
        paddingVertical: 7,
      })}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          flex: compact ? undefined : 1,
          minWidth: 0,
          width: compact ? "100%" : undefined,
        }}
      >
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
            fontWeight: "500",
            flex: 1,
            minWidth: 0,
          }}
        >
          {data.taskTitle}
        </Text>
      </View>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          flexShrink: 0,
          maxWidth: compact ? "100%" : "44%",
        }}
      >
        {data.provider && ProviderIcon ? (
          <ProviderIcon
            provider={data.provider.split("/")[0] || data.provider}
            hostId={targetHostId}
            size={12}
            color={theme.colors.foregroundMuted}
          />
        ) : (
          <Icon icon={PASEO_BUTTERFLY_ICON} size={12} color={theme.colors.foregroundMuted} />
        )}
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 11.5,
            flexShrink: 1,
          }}
        >
          {modelBadge ? `${modelBadge} · ${location}` : location}
        </Text>
        <Icon name="ArrowUpRight" size={12} color={theme.colors.foregroundMuted} />
      </View>
    </Pressable>
  );
});

function withColorAlpha(color: string, alpha: number): string {
  const trimmed = color.trim();
  const hex = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1]!;
    const full =
      raw.length === 3
        ? raw
            .split("")
            .map((ch) => ch + ch)
            .join("")
        : raw;
    const r = Number.parseInt(full.slice(0, 2), 16);
    const g = Number.parseInt(full.slice(2, 4), 16);
    const b = Number.parseInt(full.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgb = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*[\d.]+)?\s*\)$/i,
  );
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }
  return color;
}

function isDarkSurfaceColor(color: string): boolean {
  const trimmed = color.trim();
  const hex = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1]!;
    const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
    const r = Number.parseInt(full.slice(0, 2), 16);
    const g = Number.parseInt(full.slice(2, 4), 16);
    const b = Number.parseInt(full.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
  }
  const rgb = trimmed.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgb) {
    return (0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3])) / 255 < 0.5;
  }
  return true;
}

/**
 * Ultra-slim borderless worker status row embedded INSIDE a Vesper Inbox bubble
 * (zero outer boxes between chat bubbles, while preserving live status & 1-tap navigation).
 */
const InlineBubbleDispatchRow = memo(function InlineBubbleDispatchRow({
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

  return (
    <Pressable
      onPress={() => onOpenWorker(targetHostId, data.agentId)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingVertical: 3,
        paddingHorizontal: 4,
        marginHorizontal: -4,
        borderRadius: 6,
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
      })}
    >
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: 999,
          backgroundColor: statusColor,
          flexShrink: 0,
        }}
      />
      <Text
        style={{
          color: statusColor,
          fontSize: 11,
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
          flex: 1,
          minWidth: 0,
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        }}
      >
        {data.taskTitle}
      </Text>
      <Icon name="ArrowUpRight" size={11} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
});

const USER_MESSAGE_PREVIEW_MAX_HEIGHT = 240;

const UserMessageBlock = memo(function UserMessageBlock({
  text,
  images,
  pendingImages,
  theme,
  typography,
  t,
  compact = false,
  pending = false,
  inlineMeta = false,
  originLabel,
  originIsProject = true,
  onPressOrigin,
  onOpenImagePath,
}: {
  text: string;
  images?: readonly UserMessageImageRef[];
  pendingImages?: readonly PendingPreviewImage[];
  theme: PluginTheme;
  typography: PaseoTypography;
  t: TranslateFn;
  compact?: boolean;
  pending?: boolean;
  inlineMeta?: boolean;
  originLabel?: string;
  originIsProject?: boolean;
  onPressOrigin?: () => void;
  onOpenImagePath?: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const isCollapsed = overflows && !expanded;
  const isCollapsedRef = useRef(isCollapsed);
  isCollapsedRef.current = isCollapsed;
  const prevTextRef = useRef(text);
  const bodyRef = useRef<{ getBoundingClientRect?: () => { height: number } } | null>(null);

  useEffect(() => {
    if (prevTextRef.current !== text) {
      prevTextRef.current = text;
      setOverflows(false);
      setExpanded(false);
    }
  }, [text]);

  const handleMeasuredHeight = useCallback((height: number) => {
    if (height <= 0) return;
    // While collapsed, native iOS/Android Yoga clamps the child's measured height
    // to maxHeight under overflow:"hidden". Never downgrade `overflows` while
    // clamped or onLayout will ping-pong every frame and lock ScrollView.
    if (isCollapsedRef.current) return;
    const next = height > USER_MESSAGE_PREVIEW_MAX_HEIGHT + 4;
    setOverflows((prev) => (prev === next ? prev : next));
  }, []);

  useLayoutEffect(() => {
    if (Platform.OS !== "web") return;
    if (isCollapsedRef.current) return;
    const h = bodyRef.current?.getBoundingClientRect?.().height ?? 0;
    handleMeasuredHeight(h);
  }, [handleMeasuredHeight, text]);

  const cleanText = stripInboxFeedContextBlock(text);
  const systemWake = parseSystemWakeBanner(cleanText);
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
          marginTop: 4,
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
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

  const quotedMessage = parseQuotedUserMessage(cleanText);
  const rawDisplayBody = quotedMessage ? quotedMessage.body : cleanText;
  const parsedAttachmentBody = useMemo(
    () => extractAttachedFilesFromUserMessage(rawDisplayBody),
    [rawDisplayBody],
  );
  const displayBody = parsedAttachmentBody.body;
  const attachedFiles = parsedAttachmentBody.files;

  const metaRow =
    originLabel || quotedMessage ? (
      <View
        {...(Platform.OS === "web"
          ? ({ dataSet: { pbReplyQuote: "1" } } as Record<string, unknown>)
          : {})}
        style={
          inlineMeta
            ? {
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                marginBottom: 6,
                paddingBottom: 5,
                borderBottomWidth: 1,
                borderBottomColor: withColorAlpha(theme.colors.border, 0.4),
              }
            : {
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "flex-end",
                gap: 5,
                marginBottom: 4,
                paddingHorizontal: 4,
                maxWidth: compact ? 280 : 420,
              }
        }
      >
        {originLabel ? (
          <Pressable
            onPress={onPressOrigin}
            hitSlop={4}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 2.5,
              flexShrink: 0,
              opacity: pressed ? 1 : 0.84,
            })}
          >
            <Icon
              name={originIsProject ? "Hash" : "MessageSquare"}
              size={10.5}
              color={theme.colors.accent}
            />
            <Text
              style={{
                color: theme.colors.accent,
                fontSize: 11,
                fontWeight: "600",
              }}
            >
              {originLabel}
            </Text>
          </Pressable>
        ) : null}
        {originLabel && quotedMessage ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, opacity: 0.45 }}>
            ·
          </Text>
        ) : null}
        {quotedMessage ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              flexShrink: 1,
              minWidth: 0,
              opacity: 0.62,
            }}
          >
            <Icon name="CornerUpLeft" size={10.5} color={theme.colors.foregroundMuted} />
            <Text
              numberOfLines={1}
              style={[
                {
                  flexShrink: 1,
                  minWidth: 0,
                  color: theme.colors.foregroundMuted,
                  fontSize: 11.5,
                  lineHeight: 15,
                },
                typography.uiFontFamily ? { fontFamily: typography.uiFontFamily } : undefined,
              ]}
            >
              {quotedMessage.quote}
            </Text>
          </View>
        ) : null}
      </View>
    ) : null;

  return (
    <View
      style={{
        width: "100%",
        alignItems: "flex-end",
        opacity: pending ? 0.85 : 1,
      }}
    >
      {!inlineMeta ? metaRow : null}
      <View
        testID="user-message"
        style={{
          width: "100%",
          flexDirection: "row",
          justifyContent: "flex-end",
        }}
      >
        <View style={{ alignItems: "flex-end", maxWidth: compact ? "86%" : "85%" }}>
          <View
            {...(Platform.OS === "web"
              ? ({ dataSet: { pbUserBubble: "1" } } as Record<string, unknown>)
              : {})}
            style={[
              {
                backgroundColor: withColorAlpha(
                  theme.colors.surface2,
                  isDarkSurfaceColor(theme.colors.surface0) ? 0.62 : 0.78,
                ),
                borderWidth: 1,
                borderColor: isDarkSurfaceColor(theme.colors.surface0)
                  ? "rgba(255, 255, 255, 0.06)"
                  : "rgba(15, 23, 42, 0.075)",
                borderRadius: compact ? 20 : 16,
                borderTopRightRadius: 6,
                paddingHorizontal: compact ? 15 : 16,
                paddingVertical: compact ? 10 : 12,
                minWidth: 0,
                maxWidth: "100%",
                flexShrink: 1,
                overflow: "hidden",
              },
              Platform.OS === "web"
                ? ({
                    backgroundImage: isDarkSurfaceColor(theme.colors.surface0)
                      ? "linear-gradient(180deg, rgba(255, 255, 255, 0.032) 0%, transparent 56%)"
                      : "linear-gradient(180deg, rgba(255, 255, 255, 0.55) 0%, transparent 56%)",
                    boxShadow: isDarkSurfaceColor(theme.colors.surface0)
                      ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.08), 0 6px 20px -12px rgba(0, 0, 0, 0.48)"
                      : "inset 0 0.5px 0 rgba(255, 255, 255, 0.85), 0 4px 14px -10px rgba(15, 23, 42, 0.10)",
                  } as Record<string, unknown>)
                : null,
            ]}
          >
          {inlineMeta ? metaRow : null}
          <UserMessageImageStrip
            images={images}
            pendingImages={pendingImages}
            theme={theme}
            onOpenImagePath={onOpenImagePath}
          />
          {attachedFiles.length > 0 ? (
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 6,
                marginBottom: displayBody.trim().length > 0 ? 8 : 0,
              }}
            >
              {attachedFiles.map((file, idx) => (
                <Pressable
                  key={`${file.path}-${idx}`}
                  onPress={onOpenImagePath ? () => onOpenImagePath(file.path) : undefined}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    maxWidth: "100%",
                    paddingHorizontal: 9.5,
                    paddingVertical: 5.5,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: isDarkSurfaceColor(theme.colors.surface0)
                      ? "rgba(255, 255, 255, 0.10)"
                      : "rgba(15, 23, 42, 0.10)",
                    backgroundColor: withColorAlpha(
                      theme.colors.surface1,
                      isDarkSurfaceColor(theme.colors.surface0) ? 0.72 : 0.9,
                    ),
                    opacity: pressed ? 0.78 : 1,
                  })}
                >
                  <Icon name="FileText" size={13.5} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 12.5,
                      fontWeight: "500",
                      flexShrink: 1,
                      maxWidth: compact ? 180 : 260,
                    }}
                  >
                    {file.name}
                  </Text>
                  {file.sizeLabel ? (
                    <Text
                      numberOfLines={1}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 11,
                        flexShrink: 0,
                      }}
                    >
                      {file.sizeLabel}
                    </Text>
                  ) : null}
                  {onOpenImagePath ? (
                    <Icon name="ArrowUpRight" size={11.5} color={theme.colors.foregroundMuted} />
                  ) : null}
                </Pressable>
              ))}
            </View>
          ) : null}
          {displayBody.trim().length > 0 ? (
            <View
              style={
                overflows && !expanded
                  ? ({
                      maxHeight: USER_MESSAGE_PREVIEW_MAX_HEIGHT,
                      overflow: "hidden",
                      position: "relative",
                      ...(Platform.OS === "web"
                        ? {
                            WebkitMaskImage:
                              "linear-gradient(to bottom, #000 0%, #000 calc(100% - 48px), transparent 100%)",
                            maskImage:
                              "linear-gradient(to bottom, #000 0%, #000 calc(100% - 48px), transparent 100%)",
                          }
                        : {}),
                    } as never)
                  : undefined
              }
            >
              <View
                ref={bodyRef as never}
                style={{ flexShrink: 0 }}
                onLayout={(e) => {
                  handleMeasuredHeight(e.nativeEvent?.layout?.height ?? 0);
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
                  {displayBody}
                </Text>
              </View>
              {overflows && !expanded && Platform.OS !== "web" ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: 28,
                    backgroundColor: theme.colors.surface2,
                    opacity: 0.72,
                  }}
                />
              ) : null}
            </View>
          ) : null}
          {displayBody.trim().length > 0 && overflows ? (
            <Pressable
              onPress={() => setExpanded((v) => !v)}
              hitSlop={6}
              style={({ pressed }) => ({
                alignSelf: "flex-start",
                marginTop: expanded ? 6 : 2,
                paddingVertical: 2,
                opacity: pressed ? 1 : 0.72,
              })}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 12.5,
                  fontWeight: "500",
                }}
              >
                {expanded ? t("showLessAction") : t("showMoreAction")}
              </Text>
            </Pressable>
          ) : null}
          </View>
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
  bubbleMode = false,
  isDecision = false,
  decisionRead = false,
  onToggleDecisionRead,
  originLabel,
  originIsProject = true,
  onPressOrigin,
  wakeTag,
  attachedDispatches,
  streaming = false,
  onStopStreaming,
  botHostId,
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
  bubbleMode?: boolean;
  isDecision?: boolean;
  decisionRead?: boolean;
  onToggleDecisionRead?: () => void;
  originLabel?: string;
  originIsProject?: boolean;
  onPressOrigin?: () => void;
  wakeTag?: string;
  attachedDispatches?: readonly DispatchCardData[];
  streaming?: boolean;
  onStopStreaming?: () => void;
  botHostId?: string;
  entityIndex?: MarkdownEntityIndex;
  onOpenAgent?: (hostId: string, agentId: string) => void;
  onOpenWorkspace?: (hostId: string, workspaceId: string) => void;
  onOpenFile?: (target: ParsedFileUrlTarget) => void;
  onReply?: (quote: ReplyQuoteTarget) => void;
}) {
  const displayText = useMemo(() => stripLeadingRouteEchoLine(text), [text]);
  const showReply = Boolean(onReply && displayText.trim().length > 0);
  const showBubble = compact || bubbleMode;
  const unreadDecision = isDecision && !decisionRead;
  // In bubble mode, actions tuck neatly inside the bubble footer; outside bubble mode, use hover reveal
  const useWebHoverHide = Platform.OS === "web" && !compact && !showBubble && !unreadDecision;
  const hasActions = Boolean((showReply && onReply) || (isDecision && onToggleDecisionRead));
  const hasDispatches = Boolean(attachedDispatches && attachedDispatches.length > 0 && onOpenAgent);

  const actionsRow = hasActions ? (
    <View
      testID={useWebHoverHide ? "pb-msg-actions" : undefined}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: showBubble
          ? isDecision && onToggleDecisionRead
            ? "space-between"
            : "flex-end"
          : compact
            ? "flex-end"
            : "flex-start",
        gap: 8,
        ...(showBubble
          ? {
              marginTop: 8,
              paddingTop: 6,
              borderTopWidth: 1,
              borderTopColor: withColorAlpha(theme.colors.border, 0.32),
            }
          : {}),
        ...(useWebHoverHide ? {} : unreadDecision ? { opacity: 0.96 } : { opacity: showBubble ? 0.72 : 0.55 }),
      }}
    >
      {isDecision && onToggleDecisionRead ? (
        <Pressable
          onPress={onToggleDecisionRead}
          hitSlop={4}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: unreadDecision ? 8 : 4,
            paddingVertical: unreadDecision ? 2.5 : 1.5,
            borderRadius: 999,
            borderWidth: unreadDecision ? 1 : 0,
            borderColor: unreadDecision
              ? withColorAlpha(theme.colors.statusWarning, 0.65)
              : "transparent",
            backgroundColor: unreadDecision
              ? pressed
                ? theme.colors.surface2
                : withColorAlpha(theme.colors.statusWarning, 0.08)
              : pressed
                ? theme.colors.surface2
                : "transparent",
          })}
        >
          {unreadDecision ? (
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 999,
                backgroundColor: theme.colors.statusWarning,
              }}
            />
          ) : (
            <Icon name="Check" size={11} color={theme.colors.statusSuccess} />
          )}
          <Text
            style={{
              color: unreadDecision
                ? theme.colors.statusWarning
                : theme.colors.foregroundMuted,
              fontSize: 11,
              fontWeight: unreadDecision ? "600" : "400",
            }}
          >
            {unreadDecision
              ? `${t("decisionPendingBadge" as never)} · ${t("decisionMarkReadAction" as never)}`
              : t("decisionReadBadge" as never)}
          </Text>
        </Pressable>
      ) : null}

      {showReply && onReply ? (
        <Pressable
          onPress={() =>
            onReply({
              role: "assistant",
              preview: formatReplyQuotePreview(displayText, 96),
            })
          }
          hitSlop={4}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 4,
            paddingVertical: 1,
            borderRadius: 6,
            ...(pressed ? { opacity: 1 } : {}),
          })}
        >
          <Icon name="CornerUpLeft" size={11} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("replyAction")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  ) : null;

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
        testID="assistant-message"
        {...(Platform.OS === "web" && showBubble
          ? ({
              dataSet: {
                pbAssistantBubble: "1",
                ...(unreadDecision ? { pbDecisionUnread: "1" } : {}),
              },
            } as Record<string, unknown>)
          : {})}
        style={
          showBubble
            ? [
                {
                  alignSelf: "flex-start",
                  width: compact ? "100%" : undefined,
                  maxWidth: compact ? "100%" : "90%",
                  borderRadius: compact ? 20 : 16,
                  borderTopLeftRadius: 6,
                  borderWidth: 1,
                  borderColor: unreadDecision
                    ? withColorAlpha(theme.colors.statusWarning, 0.42)
                    : isDarkSurfaceColor(theme.colors.surface0)
                      ? "rgba(255, 255, 255, 0.06)"
                      : "rgba(15, 23, 42, 0.075)",
                  backgroundColor: withColorAlpha(
                    theme.colors.surface1,
                    isDarkSurfaceColor(theme.colors.surface0) ? 0.58 : 0.78,
                  ),
                  paddingHorizontal: compact ? 15 : 16,
                  paddingVertical: compact ? 12 : 12,
                  overflow: "hidden",
                },
                Platform.OS === "web"
                  ? ({
                      backgroundImage: isDarkSurfaceColor(theme.colors.surface0)
                        ? "linear-gradient(180deg, rgba(255, 255, 255, 0.028) 0%, transparent 48%)"
                        : "linear-gradient(180deg, rgba(255, 255, 255, 0.60) 0%, transparent 48%)",
                      boxShadow: isDarkSurfaceColor(theme.colors.surface0)
                        ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.075), 0 8px 24px -16px rgba(0, 0, 0, 0.52)"
                        : "inset 0 0.5px 0 rgba(255, 255, 255, 0.90), 0 6px 18px -12px rgba(15, 23, 42, 0.09)",
                    } as Record<string, unknown>)
                  : null,
              ]
            : {
                width: "100%",
                ...(unreadDecision
                  ? {
                      borderLeftWidth: 2,
                      borderLeftColor: withColorAlpha(theme.colors.statusWarning, 0.65),
                      paddingLeft: 12,
                    }
                  : {}),
              }
        }
      >
        {originLabel || wakeTag ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 5,
              marginBottom: 6,
            }}
          >
            {originLabel ? (
              <Pressable
                onPress={onPressOrigin}
                hitSlop={4}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  opacity: pressed ? 1 : 0.82,
                })}
              >
                <Icon
                  name={originIsProject ? "Hash" : "MessageSquare"}
                  size={10.5}
                  color={theme.colors.accent}
                />
                <Text
                  style={{
                    color: theme.colors.accent,
                    fontSize: 11.5,
                    fontWeight: "600",
                    letterSpacing: 0.1,
                  }}
                >
                  {originLabel}
                </Text>
              </Pressable>
            ) : null}
            {originLabel && wakeTag ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, opacity: 0.4 }}>
                ·
              </Text>
            ) : null}
            {wakeTag ? (
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                  opacity: 0.68,
                  flexShrink: 1,
                }}
              >
                {wakeTag}
              </Text>
            ) : null}
          </View>
        ) : null}

        {displayText.trim().length > 0 ? (
          <MarkdownView
            text={displayText}
            theme={theme}
            typography={typography}
            entityIndex={entityIndex}
            onOpenAgent={onOpenAgent}
            onOpenWorkspace={onOpenWorkspace}
            onOpenFile={onOpenFile}
          />
        ) : null}

        {hasDispatches ? (
          <View
            style={{
              marginTop: displayText.trim().length > 0 ? 8 : 0,
              paddingTop: displayText.trim().length > 0 ? 6 : 0,
              borderTopWidth: displayText.trim().length > 0 ? 1 : 0,
              borderTopColor: withColorAlpha(theme.colors.border, 0.35),
              gap: 2,
            }}
          >
            {attachedDispatches!.map((d, idx) => (
              <InlineBubbleDispatchRow
                key={`${d.agentId}-${idx}`}
                data={d}
                botHostId={botHostId || ""}
                theme={theme}
                t={t}
                onOpenWorker={onOpenAgent!}
              />
            ))}
          </View>
        ) : null}

        {streaming ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginTop: displayText.trim().length > 0 || hasDispatches ? 7 : 0,
              paddingTop: displayText.trim().length > 0 || hasDispatches ? 6 : 0,
              borderTopWidth: displayText.trim().length > 0 || hasDispatches ? 1 : 0,
              borderTopColor: withColorAlpha(theme.colors.border, 0.32),
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
              <PaseoButterflyIcon size={13.5} flapping color={theme.colors.accent} />
              <Text
                numberOfLines={1}
                style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
              >
                {t("inboxStreamingHint" as never)}
              </Text>
            </View>
            {onStopStreaming ? (
              <Pressable
                onPress={onStopStreaming}
                accessibilityLabel={t("stopThreadAction" as never)}
                hitSlop={4}
                style={({ pressed }) => ({
                  width: 20,
                  height: 20,
                  borderRadius: 999,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Icon name="Square" size={9.5} color={theme.colors.statusDanger} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {showBubble && !streaming ? actionsRow : null}
      </View>
      {!showBubble ? actionsRow : null}
    </View>
  );
});

/**
 * Stable, identity-preserving action dispatchers shared by every timeline row. Rows derive
 * their per-bubble callbacks from primitive props, so parent re-renders (every streaming
 * delta / hub poll) no longer hand each historical bubble brand-new inline closures that
 * defeat `memo` and force the whole long-context transcript to re-render.
 */
interface TimelineRowActions {
  selectThread: (agentId: string) => void;
  toggleDecisionRead: (canonicalKey: string, read: boolean, rawFallbackKey?: string) => void;
  stopThread: (agentId: string) => void;
  reply: (quote: ReplyQuoteTarget) => void;
}

const TimelineAssistantRow = memo(function TimelineAssistantRow({
  actions,
  blockKey,
  decisionCanonicalKey,
  originAgentId,
  stopAgentId,
  replyEnabled,
  replyTargetAgentId,
  replyTargetThreadTitle,
  ...rest
}: Omit<
  ComponentProps<typeof AssistantMessageBlock>,
  "onToggleDecisionRead" | "onPressOrigin" | "onStopStreaming" | "onReply"
> & {
  actions: TimelineRowActions;
  blockKey: string;
  decisionCanonicalKey?: string;
  originAgentId?: string;
  stopAgentId?: string;
  replyEnabled: boolean;
  replyTargetAgentId?: string;
  replyTargetThreadTitle?: string;
}) {
  const decisionRead = rest.decisionRead ?? false;
  const onToggleDecisionRead = useMemo(
    () =>
      decisionCanonicalKey
        ? () => actions.toggleDecisionRead(decisionCanonicalKey, !decisionRead, blockKey)
        : undefined,
    [actions, blockKey, decisionCanonicalKey, decisionRead],
  );
  const onPressOrigin = useMemo(
    () => (originAgentId ? () => actions.selectThread(originAgentId) : undefined),
    [actions, originAgentId],
  );
  const onStopStreaming = useMemo(
    () => (stopAgentId ? () => actions.stopThread(stopAgentId) : undefined),
    [actions, stopAgentId],
  );
  const onReply = useMemo(
    () =>
      replyEnabled
        ? (target: ReplyQuoteTarget) =>
            actions.reply({
              ...target,
              ...(decisionCanonicalKey ? { decisionBlockKey: decisionCanonicalKey } : {}),
              ...(replyTargetAgentId !== undefined
                ? { targetAgentId: replyTargetAgentId, targetThreadTitle: replyTargetThreadTitle }
                : {}),
            })
        : undefined,
    [actions, decisionCanonicalKey, replyEnabled, replyTargetAgentId, replyTargetThreadTitle],
  );
  return (
    <AssistantMessageBlock
      {...rest}
      onToggleDecisionRead={onToggleDecisionRead}
      onPressOrigin={onPressOrigin}
      onStopStreaming={onStopStreaming}
      onReply={onReply}
    />
  );
});

const TimelineUserRow = memo(function TimelineUserRow({
  actions,
  originAgentId,
  ...rest
}: Omit<ComponentProps<typeof UserMessageBlock>, "onPressOrigin"> & {
  actions: TimelineRowActions;
  originAgentId?: string;
}) {
  const onPressOrigin = useMemo(
    () => (originAgentId ? () => actions.selectThread(originAgentId) : undefined),
    [actions, originAgentId],
  );
  return <UserMessageBlock {...rest} onPressOrigin={onPressOrigin} />;
});

// Decision-badge regex scans (with up-to-400-char lookahead spans) are cached per stable
// block object, so streaming deltas only re-scan the changed tail bubble instead of every
// historical assistant message in a long transcript / Unified Inbox.
const decisionRequestByBlock = new WeakMap<object, boolean>();
function isDecisionRequestMessageCached(block: { text: string }): boolean {
  const cached = decisionRequestByBlock.get(block);
  if (cached !== undefined) return cached;
  const result = isDecisionRequestMessage(block.text);
  decisionRequestByBlock.set(block, result);
  return result;
}

function groupTimelineEntries(entries: BotChatEntry[]): ChatFeedBlock[] {
  return buildChatFeedBlocks(
    entries.map((entry) => {
      const rec = entry as unknown as { timestamp?: string };
      return {
        seqStart: entry.seqStart,
        ...(typeof rec.timestamp === "string" ? { timestamp: rec.timestamp } : {}),
        item: entry.item as Record<string, unknown>,
      };
    }),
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
  placeholderOverride,
  targetOptions,
  selectedTargetId,
  recentTopicSuggestion,
  contextTargetItem,
  allThreadContextItems,
  onSelectThread,
  onSelectTarget,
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
  placeholderOverride?: string;
  targetOptions?: readonly InboxTargetOption[];
  selectedTargetId?: string | null;
  recentTopicSuggestion?: InboxTargetOption | null;
  contextTargetItem?: ThreadContextOverviewItem | null;
  allThreadContextItems?: readonly ThreadContextOverviewItem[];
  onSelectThread?: (agentId: string) => void;
  onSelectTarget?: (agentId: string | null) => void;
  onClearReplyQuote: () => void;
  onSend: (
    text: string,
    targetAgentId?: string | null,
    meta?: { decisionBlockKey?: string; attachments?: ComposerAttachmentsPayload },
  ) => Promise<boolean> | boolean | void;
  onQueue: (
    text: string,
    targetAgentId?: string | null,
    targetThreadTitle?: string | null,
    meta?: { decisionBlockKey?: string; attachments?: ComposerAttachmentsPayload },
  ) => void;
  onSteerFirstQueued: () => void;
  onStop: () => void;
  onSelectModel: (choice: ModelChoice) => void;
  onSelectThinking: (choice: ThinkingChoice) => void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [prompt, setPrompt] = useState(() => readBotDraft(botHostId));
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const inputRef = useRef<NativeTextInput | null>(null);
  const composerCardRef = useRef<View | null>(null);
  const [draftImages, setDraftImages] = useState<DraftImageAttachment[]>([]);
  const [draftFiles, setDraftFiles] = useState<DraftFileAttachment[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const draftCountsRef = useRef({ images: 0, files: 0 });
  draftCountsRef.current = { images: draftImages.length, files: draftFiles.length };
  const selectionRef = useRef<{ start: number; end: number }>({
    start: prompt.length,
    end: prompt.length,
  });
  const [cursorPos, setCursorPos] = useState<number>(prompt.length);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const [mentionHighlightIdx, setMentionHighlightIdx] = useState<number>(0);
  const [composerFocused, setComposerFocused] = useState(false);
  const [openMenu, setOpenMenu] = useState<"none" | "model" | "thinking" | "settings" | "context">("none");
  const [mobileModelCameFromSettings, setMobileModelCameFromSettings] = useState(false);

  const openPickerMenu = useCallback(
    (target: "model" | "thinking" | "settings" | "context") => {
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

  const canMentionTopics = Boolean(targetOptions && targetOptions.length > 1 && !replyQuote);
  const selectedTopicOption = useMemo(
    () =>
      canMentionTopics && selectedTargetId
        ? targetOptions?.find((opt) => opt.agentId === selectedTargetId && !opt.isGeneral) ?? null
        : null,
    [canMentionTopics, selectedTargetId, targetOptions],
  );

  const activeAtMention = useMemo(() => {
    if (!canMentionTopics || openMenu !== "none") return null;
    const found = extractActiveAtMentionQuery(prompt, cursorPos);
    if (!found) return null;
    const rangeKey = `${found.start}:${found.end}:${found.query}`;
    if (dismissedMentionKey === rangeKey) return null;
    return found;
  }, [canMentionTopics, cursorPos, dismissedMentionKey, openMenu, prompt]);

  const mentionCandidates = useMemo<readonly InboxTargetOption[]>(() => {
    if (!activeAtMention || !targetOptions) return [];
    const q = activeAtMention.query.trim().toLowerCase();
    // Put project/custom topics first so `@` defaults straight to project routing;
    // keep Inbox/General at the bottom so users can also `@总控` / `@Inbox` to clear.
    const ordered = [
      ...targetOptions.filter((opt) => !opt.isGeneral),
      ...targetOptions.filter((opt) => opt.isGeneral),
    ];
    if (!q) return ordered;
    return ordered.filter((opt) => {
      const label = opt.label.toLowerCase();
      if (label.includes(q)) return true;
      const normalized = label.replace(/[-_\s]+/g, "");
      const normQ = q.replace(/[-_\s]+/g, "");
      if (normQ && normalized.includes(normQ)) return true;
      if (opt.isGeneral && ("inbox".includes(q) || "general".includes(q) || "收件箱".includes(q) || "总控".includes(q))) {
        return true;
      }
      return false;
    });
  }, [activeAtMention, targetOptions]);

  const showAtMentionPopover = Boolean(activeAtMention);

  useEffect(() => {
    setMentionHighlightIdx(0);
  }, [activeAtMention?.query, activeAtMention?.start]);

  useEffect(() => {
    if (mentionHighlightIdx >= mentionCandidates.length && mentionCandidates.length > 0) {
      setMentionHighlightIdx(0);
    }
  }, [mentionCandidates.length, mentionHighlightIdx]);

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
    selectionRef.current = { start: next.length, end: next.length };
    setCursorPos(next.length);
  }, [botHostId]);

  const handleChangeText = useCallback(
    (nextText: string) => {
      const prevLen = promptRef.current.length;
      const delta = nextText.length - prevLen;
      const domStart =
        Platform.OS === "web"
          ? (inputRef.current as unknown as { selectionStart?: number } | null)?.selectionStart
          : undefined;
      const nextCursor =
        typeof domStart === "number" && Number.isFinite(domStart)
          ? Math.max(0, Math.min(nextText.length, domStart))
          : Math.max(0, Math.min(nextText.length, selectionRef.current.start + delta));
      selectionRef.current = { start: nextCursor, end: nextCursor };
      setCursorPos(nextCursor);
      setDismissedMentionKey(null);
      historyIdxRef.current = -1;
      setPrompt(nextText);
      writeBotDraft(botHostId, nextText);
    },
    [botHostId],
  );

  const selectMentionTopic = useCallback(
    (opt: InboxTargetOption) => {
      if (!activeAtMention) return;
      const stripped = stripMentionRange(
        promptRef.current,
        activeAtMention.start,
        activeAtMention.end,
      );
      setPrompt(stripped.text);
      writeBotDraft(botHostId, stripped.text);
      selectionRef.current = { start: stripped.cursor, end: stripped.cursor };
      setCursorPos(stripped.cursor);
      setDismissedMentionKey(null);
      setMentionHighlightIdx(0);
      onSelectTarget?.(opt.isGeneral ? null : opt.agentId);
      setTimeout(() => {
        inputRef.current?.focus?.();
        if (Platform.OS === "web") {
          const el = inputRef.current as unknown as {
            setSelectionRange?: (start: number, end: number) => void;
          } | null;
          try {
            el?.setSelectionRange?.(stripped.cursor, stripped.cursor);
          } catch {
            // ignore non-HTML inputs
          }
        }
      }, 0);
    },
    [activeAtMention, botHostId, onSelectTarget],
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
      selectionRef.current = { start: next.length, end: next.length };
      setCursorPos(next.length);
      return next;
    });
  }, [botHostId, insertRequest]);

  useEffect(() => {
    if (prompt.length === 0) {
      setInputHeight(baseMinHeight);
    }
  }, [baseMinHeight, prompt.length]);

  const addBrowserFiles = useCallback(
    async (incoming: readonly BrowserFileLike[]) => {
      if (incoming.length === 0) return;
      const { images, files, errors } = await processBrowserFiles(
        incoming,
        draftCountsRef.current,
      );
      if (images.length > 0) {
        setDraftImages((prev) => [...prev, ...images]);
      }
      if (files.length > 0) {
        setDraftFiles((prev) => [...prev, ...files]);
      }
      if (errors.length > 0) {
        toast.error(errors[0] || t("attachFailedToast"));
      }
    },
    [t, toast],
  );

  const handlePickAttachments = useCallback(async () => {
    if (Platform.OS !== "web" || busy) return;
    const picked = await openWebFilePicker({ multiple: true });
    if (picked.length > 0) {
      await addBrowserFiles(picked);
      setTimeout(() => inputRef.current?.focus?.(), 0);
    }
  }, [addBrowserFiles, busy]);

  // Web clipboard image paste + drag-and-drop onto the composer card
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const el = composerCardRef.current as unknown as {
      addEventListener?: (type: string, fn: (ev: unknown) => void) => void;
      removeEventListener?: (type: string, fn: (ev: unknown) => void) => void;
    } | null;
    if (!el?.addEventListener || !el?.removeEventListener) return;

    const onPaste = (raw: unknown) => {
      const ev = raw as {
        clipboardData?: Parameters<typeof extractFilesFromDataTransfer>[0];
        preventDefault?: () => void;
      };
      const files = extractFilesFromDataTransfer(ev.clipboardData);
      if (files.length === 0) return;
      ev.preventDefault?.();
      void addBrowserFiles(files);
    };
    const onDragEnter = (raw: unknown) => {
      const ev = raw as Parameters<typeof hasFileDragPayload>[0] & {
        preventDefault?: () => void;
      };
      if (!hasFileDragPayload(ev)) return;
      ev.preventDefault?.();
      dragDepthRef.current += 1;
      setIsDragOver(true);
    };
    const onDragOver = (raw: unknown) => {
      const ev = raw as Parameters<typeof hasFileDragPayload>[0] & {
        preventDefault?: () => void;
        dataTransfer?: { dropEffect?: string };
      };
      if (!hasFileDragPayload(ev)) return;
      ev.preventDefault?.();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (raw: unknown) => {
      const ev = raw as Parameters<typeof hasFileDragPayload>[0];
      if (!hasFileDragPayload(ev)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setIsDragOver(false);
    };
    const onDrop = (raw: unknown) => {
      const ev = raw as Parameters<typeof hasFileDragPayload>[0] & {
        preventDefault?: () => void;
        stopPropagation?: () => void;
        dataTransfer?: Parameters<typeof extractFilesFromDataTransfer>[0];
      };
      dragDepthRef.current = 0;
      setIsDragOver(false);
      const files = extractFilesFromDataTransfer(ev.dataTransfer);
      if (files.length === 0) return;
      ev.preventDefault?.();
      ev.stopPropagation?.();
      void addBrowserFiles(files);
    };

    el.addEventListener("paste", onPaste);
    el.addEventListener("dragenter", onDragEnter);
    el.addEventListener("dragover", onDragOver);
    el.addEventListener("dragleave", onDragLeave);
    el.addEventListener("drop", onDrop);
    return () => {
      el.removeEventListener?.("paste", onPaste);
      el.removeEventListener?.("dragenter", onDragEnter);
      el.removeEventListener?.("dragover", onDragOver);
      el.removeEventListener?.("dragleave", onDragLeave);
      el.removeEventListener?.("drop", onDrop);
    };
  }, [addBrowserFiles]);

  const composeWithQuote = useCallback(
    (rawText: string) => {
      if (!replyQuote) return rawText;
      return `> ${replyQuote.preview}\n\n${rawText}`;
    },
    [replyQuote],
  );

  const hasDraftAttachments = draftImages.length > 0 || draftFiles.length > 0;
  const canSendNow = prompt.trim().length > 0 || hasDraftAttachments;

  const submit = useCallback(
    (forceSteer = false) => {
      const trimmed = prompt.trim();
      const attachments = buildComposerAttachmentsPayload(draftImages, draftFiles);
      if (!trimmed && !attachments) {
        if (forceSteer && hasQueuedItems) {
          onSteerFirstQueued();
        }
        return;
      }
      const composed = trimmed ? composeWithQuote(trimmed) : "";
      const selectedTargetOption = targetOptions?.find(
        (opt) => opt.agentId === (selectedTargetId ?? null),
      );
      const effectiveTargetId = replyQuote?.targetAgentId ?? selectedTargetId ?? null;
      const effectiveTargetTitle =
        replyQuote?.targetThreadTitle ??
        (selectedTargetOption && !selectedTargetOption.isGeneral
          ? selectedTargetOption.label
          : null);
      const decisionBlockKey = replyQuote?.decisionBlockKey;
      historyIdxRef.current = -1;
      setPrompt("");
      writeBotDraft(botHostId, "");
      setDraftImages([]);
      setDraftFiles([]);
      selectionRef.current = { start: 0, end: 0 };
      setCursorPos(0);
      setDismissedMentionKey(null);
      setInputHeight(baseMinHeight);
      if (replyQuote) {
        onClearReplyQuote();
      } else if (selectedTargetId) {
        // Reset the `@topic` capsule after send so the next unrelated message never
        // accidentally routes to the previous topic.
        onSelectTarget?.(null);
      }

      const sendMeta =
        decisionBlockKey || attachments
          ? {
              ...(decisionBlockKey ? { decisionBlockKey } : {}),
              ...(attachments ? { attachments } : {}),
            }
          : undefined;

      if ((isRunning || busy) && !forceSteer) {
        onQueue(
          composed,
          effectiveTargetId,
          effectiveTargetTitle,
          sendMeta,
        );
        return;
      }

      void onSend(
        composed,
        effectiveTargetId,
        sendMeta,
      );
    },
    [
      baseMinHeight,
      botHostId,
      busy,
      composeWithQuote,
      draftFiles,
      draftImages,
      hasQueuedItems,
      isRunning,
      onClearReplyQuote,
      onQueue,
      onSelectTarget,
      onSend,
      onSteerFirstQueued,
      prompt,
      replyQuote,
      selectedTargetId,
      targetOptions,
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
      target?: {
        selectionStart?: number;
        selectionEnd?: number;
      };
      preventDefault?: () => void;
    }) => {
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

      // Allow Backspace at caret 0 (both Web and Native) to delete the active `@topic` capsule directly
      if (
        ne.key === "Backspace" &&
        !ne.metaKey &&
        !ne.ctrlKey &&
        !ne.altKey &&
        selectedTopicOption &&
        !replyQuote
      ) {
        const domTarget = event.target;
        const refEl =
          Platform.OS === "web"
            ? (inputRef.current as unknown as {
                selectionStart?: number;
                selectionEnd?: number;
              } | null)
            : null;
        const selStart =
          typeof domTarget?.selectionStart === "number"
            ? domTarget.selectionStart
            : typeof refEl?.selectionStart === "number"
              ? refEl.selectionStart
              : promptRef.current.length === 0
                ? 0
                : selectionRef.current.start;
        const selEnd =
          typeof domTarget?.selectionEnd === "number"
            ? domTarget.selectionEnd
            : typeof refEl?.selectionEnd === "number"
              ? refEl.selectionEnd
              : promptRef.current.length === 0
                ? 0
                : selectionRef.current.end;
        if (selStart === 0 && selEnd === 0) {
          event.preventDefault?.();
          onSelectTarget?.(null);
          return;
        }
      }

      if (Platform.OS !== "web") return;

      // Keyboard navigation when the `@topic` autocomplete popover is open
      if (showAtMentionPopover && activeAtMention) {
        if (ne.key === "ArrowDown") {
          if (mentionCandidates.length > 0) {
            event.preventDefault?.();
            setMentionHighlightIdx((prev) => (prev + 1) % mentionCandidates.length);
          }
          return;
        }
        if (ne.key === "ArrowUp") {
          if (mentionCandidates.length > 0) {
            event.preventDefault?.();
            setMentionHighlightIdx(
              (prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length,
            );
          }
          return;
        }
        if (ne.key === "Escape") {
          event.preventDefault?.();
          setDismissedMentionKey(
            `${activeAtMention.start}:${activeAtMention.end}:${activeAtMention.query}`,
          );
          return;
        }
        if ((ne.key === "Enter" || ne.key === "Tab") && !ne.shiftKey && !ne.metaKey && !ne.ctrlKey && !ne.altKey) {
          const picked = mentionCandidates[mentionHighlightIdx] ?? mentionCandidates[0];
          if (picked) {
            event.preventDefault?.();
            selectMentionTopic(picked);
            return;
          }
        }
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
            selectionRef.current = { start: recalled.length, end: recalled.length };
            setCursorPos(recalled.length);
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
          selectionRef.current = { start: restored.length, end: restored.length };
          setCursorPos(restored.length);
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
    [
      activeAtMention,
      botHostId,
      isRunning,
      mentionCandidates,
      mentionHighlightIdx,
      onClearReplyQuote,
      onSelectTarget,
      replyQuote,
      selectMentionTopic,
      selectedTopicOption,
      sentHistory,
      showAtMentionPopover,
      submit,
      typography.sendShortcut,
    ],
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

      {useFloatingPopover && openMenu === "context" ? (
        <View
          testID="pb-context-usage-popover"
          style={[
            {
              position: "absolute",
              bottom: "100%",
              right: 0,
              marginBottom: 8,
              width: 300,
              maxWidth: "100%",
              borderRadius: 14,
              borderWidth: 1,
              borderColor: isDarkSurfaceColor(theme.colors.surface0)
                ? "rgba(255, 255, 255, 0.08)"
                : withColorAlpha(theme.colors.border, 0.72),
              backgroundColor: withColorAlpha(
                theme.colors.surface1,
                isDarkSurfaceColor(theme.colors.surface0) ? 0.84 : 0.94,
              ),
              zIndex: 50,
              overflow: "hidden",
            },
            Platform.OS === "web"
              ? ({
                  backdropFilter: "blur(24px) saturate(165%)",
                  WebkitBackdropFilter: "blur(24px) saturate(165%)",
                  boxShadow: isDarkSurfaceColor(theme.colors.surface0)
                    ? "0 12px 34px rgba(0, 0, 0, 0.42), inset 0 0.5px 0 rgba(255, 255, 255, 0.08)"
                    : "0 10px 28px rgba(15, 23, 42, 0.14), inset 0 0.5px 0 rgba(255, 255, 255, 0.8)",
                } as Record<string, unknown>)
              : null,
          ]}
        >
          <ContextUsagePopoverContent
            theme={theme}
            t={t}
            targetItem={contextTargetItem ?? null}
            allItems={allThreadContextItems ?? []}
            onSelectThread={onSelectThread}
            onClose={() => setOpenMenu("none")}
          />
        </View>
      ) : null}

      {showAtMentionPopover ? (
        <View
          testID="pb-at-mention-popover"
          style={[
            {
              position: "absolute",
              bottom: "100%",
              left: 0,
              right: compact ? 0 : undefined,
              marginBottom: 8,
              minWidth: compact ? undefined : 230,
              maxWidth: compact ? undefined : 320,
              maxHeight: 220,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: isDarkSurfaceColor(theme.colors.surface0)
                ? "rgba(255, 255, 255, 0.08)"
                : "rgba(15, 23, 42, 0.085)",
              backgroundColor: withColorAlpha(
                theme.colors.surface1,
                isDarkSurfaceColor(theme.colors.surface0) ? 0.62 : 0.78,
              ),
              paddingVertical: 5,
              zIndex: 60,
              overflow: "hidden",
            },
            Platform.OS === "web"
              ? ({
                  backdropFilter: "blur(24px) saturate(170%)",
                  WebkitBackdropFilter: "blur(24px) saturate(170%)",
                  boxShadow: isDarkSurfaceColor(theme.colors.surface0)
                    ? "0 14px 34px -10px rgba(0, 0, 0, 0.58), inset 0 0.5px 0 rgba(255, 255, 255, 0.12)"
                    : "0 12px 28px -10px rgba(15, 23, 42, 0.12), inset 0 0.5px 0 rgba(255, 255, 255, 0.92)",
                } as Record<string, unknown>)
              : null,
          ]}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 10,
              paddingVertical: 4,
              gap: 8,
            }}
          >
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 10.5,
                fontWeight: "600",
                opacity: 0.72,
              }}
            >
              {t("inboxTargetPickerTitle" as never)}
            </Text>
            {Platform.OS === "web" && !compact ? (
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 10,
                  opacity: 0.5,
                }}
              >
                ↑↓ · Enter
              </Text>
            ) : null}
          </View>
          {mentionCandidates.length === 0 ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                paddingHorizontal: 10,
                paddingVertical: 8,
                opacity: 0.7,
              }}
            >
              {t("inboxAtMentionNoMatch" as never)}
            </Text>
          ) : (
            <ScrollView
              keyboardShouldPersistTaps="always"
              style={{ maxHeight: 184 }}
            >
              {mentionCandidates.map((opt, idx) => {
                const highlighted = idx === mentionHighlightIdx;
                const active = (selectedTargetId ?? null) === opt.agentId;
                return (
                  <Pressable
                    key={opt.agentId ?? "general"}
                    onPress={() => selectMentionTopic(opt)}
                    onHoverIn={
                      Platform.OS === "web" ? () => setMentionHighlightIdx(idx) : undefined
                    }
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 7,
                      paddingHorizontal: 10,
                      paddingVertical: compact ? 9 : 6.5,
                      backgroundColor:
                        highlighted || pressed
                          ? theme.colors.surface2
                          : "transparent",
                    })}
                  >
                    <Icon
                      name={opt.isGeneral ? "Inbox" : "Hash"}
                      size={12.5}
                      color={
                        highlighted || active
                          ? theme.colors.accent
                          : theme.colors.foregroundMuted
                      }
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        color:
                          highlighted || active
                            ? theme.colors.foreground
                            : theme.colors.foregroundMuted,
                        fontSize: compact ? 13.5 : 12.5,
                        fontWeight: highlighted || active ? "600" : "400",
                      }}
                    >
                      {opt.label}
                    </Text>
                    {active ? <Icon name="Check" size={12} color={theme.colors.accent} /> : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          )}
        </View>
      ) : null}

      {!useFloatingPopover ? (
        <Modal
          title={
            openMenu === "model"
              ? t("modelModalTitle")
              : openMenu === "context"
                ? t("contextUsageTitle")
                : t("agentSettingsTitle")
          }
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
            {openMenu === "context" ? (
              <ContextUsagePopoverContent
                theme={theme}
                t={t}
                targetItem={contextTargetItem ?? null}
                allItems={allThreadContextItems ?? []}
                onSelectThread={onSelectThread}
                onClose={() => setOpenMenu("none")}
              />
            ) : openMenu === "model" ? (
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
        ref={composerCardRef}
        testID="personal-bot-composer-card"
        {...(Platform.OS === "web"
          ? ({
              dataSet: {
                opComposerCard: "1",
                ...(composerFocused || isDragOver ? { opComposerFocused: "1" } : {}),
              },
            } as Record<string, unknown>)
          : {})}
        style={{
          width: "100%",
          position: "relative",
          borderRadius: compact ? 24 : 16,
          borderWidth: 1,
          borderColor:
            isDragOver || composerFocused ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          paddingHorizontal: compact ? 16 : 14,
          paddingTop: compact ? 11 : 12,
          paddingBottom: compact ? 9 : 10,
          gap: compact ? 8 : 10,
        }}
      >
        {isDragOver ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              zIndex: 20,
              borderRadius: compact ? 23 : 15,
              backgroundColor: withColorAlpha(theme.colors.accent, 0.14),
              alignItems: "center",
              justifyContent: "center",
              flexDirection: "row",
              gap: 8,
            }}
          >
            <Icon name="Paperclip" size={16} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
              {t("attachDropHint")}
            </Text>
          </View>
        ) : null}

        {hasDraftAttachments ? (
          <View
            testID="pb-composer-attachments-strip"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 8,
            }}
          >
            {draftImages.map((img) => (
              <View
                key={img.id}
                style={{
                  position: "relative",
                  width: 56,
                  height: 56,
                  borderRadius: 10,
                  overflow: "hidden",
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Image
                  source={{ uri: img.previewUri }}
                  resizeMode="cover"
                  style={{ width: 56, height: 56 }}
                />
                <Pressable
                  onPress={() =>
                    setDraftImages((prev) => prev.filter((item) => item.id !== img.id))
                  }
                  accessibilityLabel={t("attachRemoveLabel")}
                  hitSlop={4}
                  style={({ pressed }) => ({
                    position: "absolute",
                    top: 3,
                    right: 3,
                    width: 18,
                    height: 18,
                    borderRadius: 999,
                    backgroundColor: "rgba(15, 23, 42, 0.72)",
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: pressed ? 0.75 : 1,
                  })}
                >
                  <Icon name="X" size={10} color="#ffffff" />
                </Pressable>
              </View>
            ))}

            {draftFiles.map((file) => (
              <View
                key={file.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  maxWidth: 220,
                  paddingLeft: 9,
                  paddingRight: 6,
                  paddingVertical: 5,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: withColorAlpha(theme.colors.surface2, 0.78),
                }}
              >
                <Icon name="FileText" size={12.5} color={theme.colors.accent} />
                <View style={{ flexShrink: 1, minWidth: 0 }}>
                  <Text
                    numberOfLines={1}
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 11.5,
                      fontWeight: "500",
                    }}
                  >
                    {file.name}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}
                  >
                    {formatAttachmentSize(file.size)}
                  </Text>
                </View>
                <Pressable
                  onPress={() =>
                    setDraftFiles((prev) => prev.filter((item) => item.id !== file.id))
                  }
                  accessibilityLabel={t("attachRemoveLabel")}
                  hitSlop={4}
                  style={({ pressed }) => ({
                    width: 18,
                    height: 18,
                    borderRadius: 999,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: pressed ? 0.7 : 1,
                  })}
                >
                  <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
        {selectedTopicOption ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <View
              testID="pb-composer-topic-capsule"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingLeft: 9,
                paddingRight: 5.5,
                paddingVertical: 3.5,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: withColorAlpha(theme.colors.accent, 0.44),
                backgroundColor: withColorAlpha(theme.colors.accent, 0.13),
                maxWidth: "100%",
              }}
            >
              <Icon name="Hash" size={11.5} color={theme.colors.accent} />
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.accent,
                  fontSize: 12,
                  fontWeight: "600",
                  flexShrink: 1,
                }}
              >
                {selectedTopicOption.label}
              </Text>
              <Pressable
                onPress={() => {
                  onSelectTarget?.(null);
                  setTimeout(() => inputRef.current?.focus?.(), 0);
                }}
                accessibilityLabel={t("inboxAtMentionDeleteHint" as never)}
                hitSlop={4}
                style={({ pressed }) => ({
                  width: 16,
                  height: 16,
                  borderRadius: 999,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed
                    ? withColorAlpha(theme.colors.accent, 0.22)
                    : "transparent",
                })}
              >
                <Icon name="X" size={10.5} color={theme.colors.accent} />
              </Pressable>
            </View>
          </View>
        ) : canMentionTopics && recentTopicSuggestion && !recentTopicSuggestion.isGeneral ? (
          <View
            testID="pb-composer-recent-topic-hint"
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4.5, opacity: 0.56 }}>
              <Icon name="Inbox" size={11} color={theme.colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: "500",
                }}
              >
                {t("inboxSendingToGeneralLabel" as never)}
              </Text>
            </View>
            <Pressable
              onPress={() => {
                onSelectTarget?.(recentTopicSuggestion.agentId);
                setTimeout(() => inputRef.current?.focus?.(), 0);
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4.5,
                paddingHorizontal: 8,
                paddingVertical: 2.5,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: pressed
                  ? withColorAlpha(theme.colors.accent, 0.45)
                  : withColorAlpha(theme.colors.border, 0.72),
                backgroundColor: pressed
                  ? withColorAlpha(theme.colors.accent, 0.14)
                  : withColorAlpha(theme.colors.surface2, 0.48),
                maxWidth: "72%",
              })}
            >
              <Icon name="CornerUpLeft" size={10.5} color={theme.colors.accent} />
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: "500",
                  flexShrink: 1,
                }}
              >
                {`${t("inboxQuickRouteToPrefix" as never)} #${recentTopicSuggestion.label}`}
              </Text>
            </Pressable>
          </View>
        ) : null}

        <TextInput
          ref={inputRef}
          value={prompt}
          onChangeText={handleChangeText}
          onSelectionChange={(e) => {
            const sel = e.nativeEvent?.selection;
            if (sel && typeof sel.start === "number" && typeof sel.end === "number") {
              selectionRef.current = { start: sel.start, end: sel.end };
              setCursorPos(sel.end);
            }
          }}
          onFocus={() => setComposerFocused(true)}
          onBlur={() => setComposerFocused(false)}
          onKeyPress={handleKeyPress as never}
          onContentSizeChange={(e) => {
            const nextH = e.nativeEvent?.contentSize?.height;
            if (typeof nextH === "number" && Number.isFinite(nextH)) {
              setInputHeight(Math.max(baseMinHeight, Math.min(180, Math.ceil(nextH))));
            }
          }}
          placeholder={
            placeholderOverride ||
            (canMentionTopics
              ? t("inboxAtMentionPlaceholder" as never)
              : compact
                ? t("mobileQuickPlaceholder")
                : t("quickDispatchPlaceholder"))
          }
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
            {Platform.OS === "web" ? (
              <Pressable
                testID="pb-composer-attach-btn"
                disabled={busy}
                onPress={() => void handlePickAttachments()}
                accessibilityLabel={t("attachFilesAction")}
                style={({ pressed }) => ({
                  width: 28,
                  height: 28,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: hasDraftAttachments
                    ? withColorAlpha(theme.colors.accent, 0.5)
                    : theme.colors.border,
                  backgroundColor: pressed
                    ? theme.colors.surface2
                    : hasDraftAttachments
                      ? withColorAlpha(theme.colors.accent, 0.12)
                      : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                })}
              >
                <Icon
                  name="Paperclip"
                  size={13}
                  color={
                    hasDraftAttachments ? theme.colors.accent : theme.colors.foregroundMuted
                  }
                />
              </Pressable>
            ) : null}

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
            {contextTargetItem || (allThreadContextItems && allThreadContextItems.length > 0) ? (() => {
              const ctxUsage = contextTargetItem?.usage ?? null;
              const ctxPct =
                typeof ctxUsage?.percentage === "number" ? ctxUsage.percentage : null;
              const ctxShort = formatContextShortLabel(ctxUsage);
              const ctxSummary = formatContextSummaryLine(ctxUsage);
              const ctxWarnColor =
                ctxPct !== null && ctxPct >= 70
                  ? resolveContextColor(ctxPct, theme)
                  : theme.colors.foregroundMuted;
              return (
                <Pressable
                  testID="pb-context-window-meter"
                  onPress={() => openPickerMenu("context")}
                  accessibilityLabel={
                    ctxSummary
                      ? `${t("contextUsageTitle")}: ${ctxSummary}`
                      : t("contextUsageTitle")
                  }
                  {...(Platform.OS === "web"
                    ? ({
                        title: ctxSummary
                          ? `${contextTargetItem?.title ? `${contextTargetItem.title} · ` : ""}${ctxSummary}`
                          : t("contextUsageTitle"),
                      } as Record<string, unknown>)
                    : {})}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    height: 28,
                    paddingHorizontal: ctxShort ? 8 : 6,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor:
                      openMenu === "context"
                        ? theme.colors.accent
                        : ctxPct !== null && ctxPct >= 70
                          ? withColorAlpha(ctxWarnColor, 0.42)
                          : withColorAlpha(theme.colors.border, 0.72),
                    backgroundColor:
                      openMenu === "context" || pressed
                        ? theme.colors.surface2
                        : ctxPct !== null && ctxPct >= 70
                          ? withColorAlpha(ctxWarnColor, 0.1)
                          : "transparent",
                  })}
                >
                  <ContextRingIcon percentage={ctxPct} size={14} strokeWidth={2} theme={theme} />
                  {ctxShort ? (
                    <Text
                      style={{
                        color: ctxWarnColor,
                        fontSize: 11.5,
                        fontWeight: ctxPct !== null && ctxPct >= 70 ? "600" : "500",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {ctxShort}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })() : null}
            {isRunning && canSendNow ? (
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
                disabled={!canSendNow}
                onPress={() => submit(false)}
                style={({ pressed }) => ({
                  width: 30,
                  height: 30,
                  borderRadius: 999,
                  backgroundColor: !canSendNow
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
                    !canSendNow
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
  activeThread,
  availableThreads,
  resolvedDecisionRules,
  messageImages,
  isNewUnlinkedProject = false,
  unifiedSiblingFeeds,
  configuredProvider,
  configuredThinkingOptionId,
  pendingUserText,
  pendingUserImages,
  pendingUserTargetId,
  hosts,
  dispatchedWorkers,
  chat,
  hasOlderHistory = false,
  loadingOlderHistory = false,
  hasLoadedOlderHistory = false,
  onLoadOlderHistory,
  busy,
  entityIndex,
  insertRequest,
  failedSend,
  onRetryFailedSend,
  onDismissFailedSend,
  onSend,
  onSelectThread,
  onRespondPermissionForAgent,
  onStopAgent,
  onSelectModel,
  onSelectThinking,
  onOpenWorker,
  onOpenWorkspace,
  onOpenFile,
  onWorkerPermissionResponded,
}: BotChatViewProps) {
  const { t } = useTranslation(messages);
  const typography = usePaseoTypography(compact, theme.fontSize);
  const containerRef = useRef<View | null>(null);
  const scrollRef = useRef<{
    scrollToEnd?: (opts?: { animated?: boolean }) => void;
    scrollTo?: (opts: { x?: number; y?: number; animated?: boolean }) => void;
    getScrollableNode?: () => { scrollTop?: number; scrollHeight?: number } | null;
  } | null>(null);
  const isNearBottomRef = useRef(true);
  const isUserDraggingRef = useRef(false);
  const lastContentHeightRef = useRef(0);
  const lastScrollYRef = useRef(0);
  const lastAutoLoadAtRef = useRef(0);
  const prependAnchorRef = useRef<{
    prevScrollHeight: number;
    prevScrollTop: number;
    prevFirstKey: string | null;
  } | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [workersExpanded, setWorkersExpanded] = useState(false);
  const [bottomDockHeight, setBottomDockHeight] = useState(compact ? 132 : 164);
  const [decisionReadMap, setDecisionReadMap] = useState<Record<string, number>>(() =>
    loadPersistedDecisionRead(),
  );
  const [inboxTargetAgentId, setInboxTargetAgentId] = useState<string | null>(null);
  const keyboardOverlap = useNativeKeyboardOverlap(containerRef, () => {
    if (isNearBottomRef.current) {
      setTimeout(() => {
        scrollRef.current?.scrollToEnd?.({ animated: true });
      }, 60);
    }
  });
  const initialSnappedAgentRef = useRef<string | null>(null);
  const hostModels = useHostModels(botHostId);

  const isInboxView = !activeThread || activeThread.threadKind === "general";
  const isUnifiedInbox =
    isInboxView && Boolean(unifiedSiblingFeeds && unifiedSiblingFeeds.length > 0);
  const isFocusedSubThread = Boolean(activeThread && activeThread.threadKind !== "general");
  const focusedThreadTitle = isFocusedSubThread
    ? activeThread?.projectName || activeThread?.title || ""
    : "";

  const inboxTargetOptions = useMemo<InboxTargetOption[]>(() => {
    if (!isInboxView) return [];
    const list: InboxTargetOption[] = [
      {
        agentId: null,
        label: t("inboxTargetGeneralLabel" as never),
        isGeneral: true,
      },
    ];
    for (const th of availableThreads ?? []) {
      if (th.threadKind === "general") continue;
      list.push({
        agentId: th.agentId,
        label: th.projectName || th.title || "Thread",
        isGeneral: false,
      });
    }
    return list;
  }, [availableThreads, isInboxView, t]);

  // Clear stale target selection if the chosen project thread was archived or user left Inbox
  useEffect(() => {
    if (!isInboxView) {
      if (inboxTargetAgentId !== null) setInboxTargetAgentId(null);
      return;
    }
    if (
      inboxTargetAgentId !== null &&
      !inboxTargetOptions.some((o) => o.agentId === inboxTargetAgentId)
    ) {
      setInboxTargetAgentId(null);
    }
  }, [inboxTargetAgentId, inboxTargetOptions, isInboxView]);

  const runningSiblingThreads = useMemo(() => {
    if (!isUnifiedInbox || !unifiedSiblingFeeds) return [];
    return unifiedSiblingFeeds.filter(
      (f) => f.agent?.status === "running" || f.agent?.status === "initializing",
    );
  }, [isUnifiedInbox, unifiedSiblingFeeds]);

  const primaryIsRunning =
    chat.agent?.status === "running" || chat.agent?.status === "initializing";
  const isRunning = primaryIsRunning || runningSiblingThreads.length > 0;

  const runningThreadsList = useMemo(() => {
    const list: Array<{ agentId: string; label: string; isGeneral: boolean }> = [];
    if (primaryIsRunning && activeBotAgentId) {
      list.push({
        agentId: activeBotAgentId,
        label: isInboxView
          ? t("inboxTargetGeneralLabel" as never)
          : focusedThreadTitle || botName,
        isGeneral: isInboxView,
      });
    }
    for (const feed of runningSiblingThreads) {
      list.push({
        agentId: feed.thread.agentId,
        label: feed.thread.projectName || feed.thread.title || "Thread",
        isGeneral: false,
      });
    }
    return list;
  }, [
    activeBotAgentId,
    botName,
    focusedThreadTitle,
    isInboxView,
    primaryIsRunning,
    runningSiblingThreads,
    t,
  ]);

  const runningAgentIds = useMemo(() => {
    const s = new Set<string>();
    for (const r of runningThreadsList) s.add(r.agentId);
    return s;
  }, [runningThreadsList]);

  const aggregatedPermissions = useMemo(() => {
    const list: Array<{
      agentId: string;
      threadTitle: string | null;
      perm: NonNullable<BotChatState["agent"]>["pendingPermissions"][number];
    }> = [];
    for (const perm of chat.agent?.pendingPermissions ?? []) {
      list.push({
        agentId: activeBotAgentId || "",
        threadTitle: null,
        perm,
      });
    }
    if (isUnifiedInbox && unifiedSiblingFeeds) {
      for (const feed of unifiedSiblingFeeds) {
        for (const perm of feed.agent?.pendingPermissions ?? []) {
          list.push({
            agentId: feed.thread.agentId,
            threadTitle: feed.thread.projectName || feed.thread.title,
            perm,
          });
        }
      }
    }
    return list;
  }, [activeBotAgentId, chat.agent?.pendingPermissions, isUnifiedInbox, unifiedSiblingFeeds]);

  type InboxFoldedBlock = MergedChatFeedBlock & {
    attachedDispatches?: DispatchCardData[];
    attachedWakeTag?: string;
  };

  const computedBlocks = useMemo<InboxFoldedBlock[]>(() => {
    let raw: MergedChatFeedBlock[];
    if (isUnifiedInbox && unifiedSiblingFeeds && activeBotAgentId) {
      const primaryMeta: ThreadFeedSourceMeta = {
        agentId: activeBotAgentId,
        title: activeThread?.title || botName,
        threadKind: "general",
        projectName: null,
      };
      raw = mergeThreadFeedBlocks([
        {
          thread: primaryMeta,
          entries: chat.entries as unknown as Array<{
            seqStart: number;
            timestamp?: string;
            item: Record<string, unknown>;
          }>,
        },
        ...unifiedSiblingFeeds.map((f) => ({
          thread: {
            agentId: f.thread.agentId,
            title: f.thread.title || f.thread.projectName || "Thread",
            threadKind: f.thread.threadKind,
            projectName: f.thread.projectName ?? null,
          } satisfies ThreadFeedSourceMeta,
          entries: f.entries as unknown as Array<{
            seqStart: number;
            timestamp?: string;
            item: Record<string, unknown>;
          }>,
        })),
      ]);
    } else {
      raw = groupTimelineEntries(chat.entries);
    }

    const isNoisyInterruptedDispatch = (data: DispatchCardData): boolean =>
      data.status === "idle" &&
      typeof data.summary === "string" &&
      data.summary.trim().toLowerCase() === "interrupted";

    // Pure-bubble Inbox mode:
    // Every visible item in Inbox is strictly a User bubble (right) or Vesper bubble (left).
    // Hide raw tool/reasoning activity groups, and fold each thread's dispatch cards and
    // system wake banners directly INSIDE the corresponding Vesper bubble!
    if (isInboxView) {
      const pendingDispatchesByThread = new Map<string, DispatchCardData[]>();
      const pendingWakeByThread = new Map<string, string>();
      const silentArchiveSweepByThread = new Set<string>();
      const result: InboxFoldedBlock[] = [];

      const formatWakeTag = (wake: NonNullable<ReturnType<typeof parseSystemWakeBanner>>): string => {
        if (wake.kind === "routine") {
          return wake.summary ? `${t("autoRoutineBannerLabel")} · ${wake.summary}` : t("autoRoutineBannerLabel");
        }
        if (wake.kind === "heartbeat") return t("autoHeartbeatBannerLabel");
        if (wake.kind === "sync") return t("autoSyncBannerLabel");
        return t("autoWakeBannerLabel");
      };

      const pushDispatch = (threadKey: string, data: DispatchCardData) => {
        const list = pendingDispatchesByThread.get(threadKey) ?? [];
        // Deduplicate by agentId within the same turn, keeping latest status
        const existingIdx = list.findIndex((d) => d.agentId === data.agentId);
        if (existingIdx >= 0) list[existingIdx] = data;
        else list.push(data);
        pendingDispatchesByThread.set(threadKey, list);
      };

      const mergeOrFilterOrphanDispatches = (
        threadKey: string,
        dispatches: DispatchCardData[],
      ): DispatchCardData[] => {
        const remaining: DispatchCardData[] = [];
        for (const d of dispatches) {
          let handled = false;
          const scanFloor = Math.max(0, result.length - 6);
          for (let i = result.length - 1; i >= scanFloor; i--) {
            const prev = result[i]!;
            if (prev.kind !== "assistant") continue;
            const sameThread = (prev.sourceThread?.agentId ?? "__primary__") === threadKey;
            const hasInAttached = Boolean(
              prev.attachedDispatches?.some((ad) => ad.agentId === d.agentId),
            );
            if (hasInAttached) {
              handled = true;
              break;
            }
            // Cross-thread dispatch card whose worker is already announced inside a recent
            // Vesper reply bubble (e.g. dispatched from Inbox for a #project thread): fold
            // directly into that reply bubble instead of spawning a detached duplicate bubble.
            if (prev.text && prev.text.includes(d.agentId)) {
              result[i] = {
                ...prev,
                attachedDispatches: [...(prev.attachedDispatches ?? []), d],
              };
              handled = true;
              break;
            }
            if (sameThread && prev.attachedDispatches?.length) {
              break;
            }
          }
          if (!handled) remaining.push(d);
        }
        return remaining;
      };

      for (const b of raw) {
        if (b.kind === "activity_group") continue;
        const threadKey = b.sourceThread?.agentId ?? "__primary__";

        if (b.kind === "dispatch") {
          if (isNoisyInterruptedDispatch(b.data)) continue;
          pushDispatch(threadKey, b.data);
          continue;
        }

        if (b.kind === "user") {
          const wake = parseSystemWakeBanner(b.text);
          if (wake) {
            if (wake.isArchiveSweep) {
              silentArchiveSweepByThread.add(threadKey);
              pendingWakeByThread.delete(threadKey);
              continue;
            }
            silentArchiveSweepByThread.delete(threadKey);
            if (!shouldFoldSystemWakeIntoDispatch(wake) || !pendingDispatchesByThread.has(threadKey)) {
              pendingWakeByThread.set(threadKey, formatWakeTag(wake));
            }
            continue;
          }
          // Real user message — discard stale wake tags from prior failed wakes,
          // and flush any orphan pending dispatches for this thread as a bubble first
          silentArchiveSweepByThread.delete(threadKey);
          const rawOrphans = pendingDispatchesByThread.get(threadKey);
          const orphanWake = pendingWakeByThread.get(threadKey);
          pendingDispatchesByThread.delete(threadKey);
          pendingWakeByThread.delete(threadKey);
          const orphanDispatches = rawOrphans
            ? mergeOrFilterOrphanDispatches(threadKey, rawOrphans)
            : undefined;
          if (orphanDispatches && orphanDispatches.length > 0) {
            result.push({
              kind: "assistant",
              key: `${b.key}-pre-dispatch`,
              text: "",
              sourceThread: b.sourceThread,
              attachedDispatches: orphanDispatches,
              ...(orphanWake ? { attachedWakeTag: orphanWake } : {}),
            });
          }
          result.push(b);
          continue;
        }

        if (b.kind === "assistant") {
          const dispatches = [...(pendingDispatchesByThread.get(threadKey) ?? [])];
          pendingDispatchesByThread.delete(threadKey);
          // Also claim any pending sibling-thread dispatch card whose worker agentId is
          // explicitly referenced by this reply (cross-thread dispatch from Inbox -> #project).
          if (b.text && pendingDispatchesByThread.size > 0) {
            for (const [otherKey, otherList] of pendingDispatchesByThread.entries()) {
              if (otherKey === threadKey || otherList.length === 0) continue;
              const kept: DispatchCardData[] = [];
              for (const d of otherList) {
                if (b.text.includes(d.agentId)) {
                  const idx = dispatches.findIndex((x) => x.agentId === d.agentId);
                  if (idx >= 0) dispatches[idx] = d;
                  else dispatches.push(d);
                } else {
                  kept.push(d);
                }
              }
              if (kept.length === 0) pendingDispatchesByThread.delete(otherKey);
              else pendingDispatchesByThread.set(otherKey, kept);
            }
          }
          const wakeTag = pendingWakeByThread.get(threadKey);
          pendingWakeByThread.delete(threadKey);
          const wasSilentArchiveSweep = silentArchiveSweepByThread.delete(threadKey);
          // Hide historical pure archive-sweep housekeeping replies from Unified Inbox so
          // routine cleanup never drowns out real tasks and pending-decision bubbles.
          if (wasSilentArchiveSweep && dispatches.length === 0) {
            continue;
          }
          result.push({
            ...b,
            ...(dispatches.length > 0 ? { attachedDispatches: dispatches } : {}),
            ...(wakeTag ? { attachedWakeTag: wakeTag } : {}),
          });
        }
      }

      // Flush any trailing in-flight dispatches (before Vesper finishes streaming its reply)
      // as a clean Vesper bubble so nothing ever renders outside bubbles!
      for (const [threadKey, rawDispatches] of pendingDispatchesByThread.entries()) {
        const dispatches = mergeOrFilterOrphanDispatches(threadKey, rawDispatches);
        if (dispatches.length === 0) continue;
        const sample = raw.find((r) => (r.sourceThread?.agentId ?? "__primary__") === threadKey);
        const wakeTag = pendingWakeByThread.get(threadKey);
        pendingWakeByThread.delete(threadKey);
        result.push({
          kind: "assistant",
          key: `trailing-dispatch-${threadKey}-${dispatches[0]!.agentId}`,
          text: "",
          sourceThread: sample?.sourceThread,
          attachedDispatches: dispatches,
          ...(wakeTag ? { attachedWakeTag: wakeTag } : {}),
        });
      }

      return result;
    }
    // Single-thread view: also hide historical pure archive-sweep housekeeping turns
    // (their wake banner, tool activity, and "无需回复" summary) so `#project` threads
    // stay focused on real work.
    const singleResult: InboxFoldedBlock[] = [];
    let skippingArchiveSweepTurn = false;
    for (const b of raw) {
      if (b.kind === "dispatch" && isNoisyInterruptedDispatch(b.data)) continue;
      if (b.kind === "user") {
        const wake = parseSystemWakeBanner(b.text);
        if (wake?.isArchiveSweep) {
          skippingArchiveSweepTurn = true;
          continue;
        }
        skippingArchiveSweepTurn = false;
        singleResult.push(b);
        continue;
      }
      if (skippingArchiveSweepTurn) {
        if (b.kind === "activity_group") continue;
        if (b.kind === "assistant") {
          skippingArchiveSweepTurn = false;
          continue;
        }
      }
      singleResult.push(b);
    }
    return singleResult;
  }, [activeBotAgentId, activeThread?.title, botName, chat.entries, isInboxView, isUnifiedInbox, t, unifiedSiblingFeeds]);

  // Structural sharing across recomputes: every streaming delta (or hub poll) rebuilds the
  // whole feed with fresh block objects. Reusing the previous reference for every unchanged
  // block keeps `items` / `data` / `attachedDispatches` props identical so memoized
  // historical rows (and their Markdown) skip re-rendering; only the live tail re-renders.
  const prevBlocksRef = useRef<readonly InboxFoldedBlock[]>([]);
  const blocks = useMemo(() => {
    const stable = reuseStableKeyedItems(prevBlocksRef.current, computedBlocks);
    prevBlocksRef.current = stable;
    return stable;
  }, [computedBlocks]);

  const recentFeedTopicOption = useMemo<InboxTargetOption | null>(() => {
    if (!isInboxView || inboxTargetOptions.length <= 1) return null;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]!;
      if (b.kind !== "assistant" && b.kind !== "user") continue;
      if (b.kind === "user" && parseSystemWakeBanner(stripInboxFeedContextBlock(b.text))) {
        continue;
      }
      const source = b.sourceThread;
      if (!source || source.threadKind === "general") return null;
      return (
        inboxTargetOptions.find((opt) => !opt.isGeneral && opt.agentId === source.agentId) ??
        null
      );
    }
    return null;
  }, [blocks, inboxTargetOptions, isInboxView]);

  const lastBlockByThread = useMemo(() => {
    const map = new Map<string, { key: string; kind: InboxFoldedBlock["kind"] }>();
    for (const b of blocks) {
      const ownerId = b.sourceThread?.agentId ?? activeBotAgentId ?? "";
      if (ownerId) {
        map.set(ownerId, { key: b.key, kind: b.kind });
      }
    }
    return map;
  }, [activeBotAgentId, blocks]);

  // Canonical cross-view decision key (`<agentId>:<rawBlockKey>`) so read/unread state
  // stays 100% synchronized between Unified Inbox and individual `# project` Thread views!
  const getCanonicalDecisionKey = useCallback(
    (block: InboxFoldedBlock): string => {
      const ownerId = block.sourceThread?.agentId || activeBotAgentId || "";
      const rawKey =
        ownerId && block.key.startsWith(`${ownerId}:`)
          ? block.key.slice(ownerId.length + 1)
          : block.key;
      return ownerId ? `${ownerId}:${rawKey}` : block.key;
    },
    [activeBotAgentId],
  );

  const decisionMetaByKey = useMemo(() => {
    const map = new Map<
      string,
      {
        canonicalKey: string;
        threadAgentId: string | null;
        text: string;
        timestampMs?: number;
      }
    >();
    for (const b of blocks) {
      if (b.kind === "assistant" && isDecisionRequestMessageCached(b)) {
        const canonicalKey = getCanonicalDecisionKey(b);
        map.set(b.key, {
          canonicalKey,
          threadAgentId: b.sourceThread?.agentId ?? activeBotAgentId,
          text: b.text,
          timestampMs: b.timestampMs,
        });
      }
    }
    return map;
  }, [activeBotAgentId, blocks, getCanonicalDecisionKey]);

  const isDecisionKeyRead = useCallback(
    (
      meta: {
        canonicalKey: string;
        threadAgentId: string | null;
        text: string;
        timestampMs?: number;
      },
      rawFallbackKey?: string,
    ): boolean => {
      const localVal =
        decisionReadMap[meta.canonicalKey] ??
        (rawFallbackKey ? decisionReadMap[rawFallbackKey] : undefined);
      if (typeof localVal === "number") {
        if (localVal > 0) return true;
        if (localVal < 0) {
          // User explicitly toggled this decision back to unread at `unreadAt`;
          // only a newer bot resolution rule created AFTER `unreadAt` can re-resolve it.
          const unreadAt = -localVal;
          const newerRules = (resolvedDecisionRules ?? []).filter(
            (r) => r.resolvedAtMs > unreadAt,
          );
          return isDecisionResolvedByRules(
            {
              threadAgentId: meta.threadAgentId,
              text: meta.text,
              timestampMs: meta.timestampMs,
            },
            newerRules,
          );
        }
      }
      return isDecisionResolvedByRules(
        {
          threadAgentId: meta.threadAgentId,
          text: meta.text,
          timestampMs: meta.timestampMs,
        },
        resolvedDecisionRules,
      );
    },
    [decisionReadMap, resolvedDecisionRules],
  );

  const unreadDecisionKeys = useMemo(() => {
    const keys: string[] = [];
    for (const [blockKey, meta] of decisionMetaByKey.entries()) {
      if (!isDecisionKeyRead(meta, blockKey)) {
        keys.push(meta.canonicalKey);
      }
    }
    return keys;
  }, [decisionMetaByKey, isDecisionKeyRead]);

  useEffect(() => {
    setLiveUnreadDecisionKeys(unreadDecisionKeys);
    return () => {
      setLiveUnreadDecisionKeys(null);
    };
  }, [unreadDecisionKeys]);

  const markDecisionRead = useCallback((canonicalKey: string, read: boolean, rawFallbackKey?: string) => {
    setDecisionReadMap((prev) => {
      const next = { ...prev };
      if (read) {
        next[canonicalKey] = Date.now();
      } else {
        // Store negative timestamp so manually toggling a bot-resolved decision back to
        // unread overrides prior bot rules cleanly.
        next[canonicalKey] = -Date.now();
        if (rawFallbackKey && rawFallbackKey !== canonicalKey) delete next[rawFallbackKey];
      }
      savePersistedDecisionRead(next);
      return next;
    });
  }, []);

  const markLatestThreadDecisionRead = useCallback(
    (targetAgentId: string | null | undefined) => {
      const destId = targetAgentId ?? activeBotAgentId;
      if (!destId) return;
      const unreadInThread: string[] = [];
      for (const [blockKey, meta] of decisionMetaByKey.entries()) {
        if (meta.threadAgentId === destId && !isDecisionKeyRead(meta, blockKey)) {
          unreadInThread.push(meta.canonicalKey);
        }
      }
      // If there is exactly ONE open decision in this thread, mark it read immediately.
      // When MULTIPLE open decisions exist and the user didn't quote a specific one,
      // let Vesper's `personal_bot_mark_decisions_read` mark the exact handled decision(s)
      // instead of guessing the latest bubble.
      if (unreadInThread.length === 1) {
        markDecisionRead(unreadInThread[0]!, true);
      }
    },
    [activeBotAgentId, decisionMetaByKey, isDecisionKeyRead, markDecisionRead],
  );

  const markAllDecisionsRead = useCallback(() => {
    if (unreadDecisionKeys.length === 0) return;
    setDecisionReadMap((prev) => {
      const now = Date.now();
      const next = { ...prev };
      for (const k of unreadDecisionKeys) {
        next[k] = now;
      }
      savePersistedDecisionRead(next);
      return next;
    });
  }, [unreadDecisionKeys]);

  const {
    items: workerPendingPermissions,
    respondPermission: respondWorkerPermission,
  } = useWorkerPendingPermissions(dispatchedWorkers);

  const hasMessages =
    blocks.length > 0 ||
    Boolean(pendingUserText) ||
    isRunning ||
    aggregatedPermissions.length > 0 ||
    workerPendingPermissions.length > 0;
  const isHydrating =
    hubLoading || (Boolean(activeBotAgentId) && !chat.hydrated);

  // Historical DispatchCards in this conversation, kept referentially stable while their
  // content is unchanged so the derived entity index below does not churn on every
  // streaming delta (a new index object re-renders every Markdown bubble in the transcript).
  const prevHistoricalDispatchesRef = useRef<readonly DispatchCardData[]>([]);
  const historicalDispatches = useMemo(() => {
    const list: DispatchCardData[] = [];
    for (const block of blocks) {
      if (block.kind === "dispatch" && block.data) list.push(block.data);
      if (block.attachedDispatches) list.push(...block.attachedDispatches);
    }
    if (structurallyEqual(prevHistoricalDispatchesRef.current, list, 3)) {
      return prevHistoricalDispatchesRef.current;
    }
    prevHistoricalDispatchesRef.current = list;
    return list;
  }, [blocks]);

  // Augment live entityIndex with historical DispatchCards in this conversation so archived
  // or older worker mentions still resolve their exact harness icon and unified member name.
  const effectiveEntityIndex = useMemo<MarkdownEntityIndex | undefined>(() => {
    const mergedAgents = new Map(entityIndex?.agentsByKey ?? []);
    let added = false;
    const indexDispatch = (d: DispatchCardData) => {
      if (!d?.agentId) return;
      const prev = mergedAgents.get(d.agentId);
      const next = {
        agentId: d.agentId,
        hostId: prev?.hostId || d.hostId || botHostId,
        title: prev?.title || d.taskTitle,
        workspaceName: prev?.workspaceName || d.workspaceName,
        provider: prev?.provider || d.provider,
        status: prev?.status,
      };
      if (!prev || !prev.provider || !prev.title) {
        mergedAgents.set(d.agentId, next);
        if (d.agentId.length >= 8) mergedAgents.set(d.agentId.slice(0, 8), next);
        if (d.agentId.length >= 7) mergedAgents.set(d.agentId.slice(0, 7), next);
        added = true;
      }
    };
    for (const d of historicalDispatches) {
      indexDispatch(d);
    }
    if (!added) return entityIndex;
    return {
      defaultHostId: entityIndex?.defaultHostId ?? botHostId,
      agentsByKey: mergedAgents,
      workspacesById: entityIndex?.workspacesById ?? new Map(),
    };
  }, [botHostId, entityIndex, historicalDispatches]);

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
      lastContentHeightRef.current = 0;
      lastScrollYRef.current = 0;
      lastAutoLoadAtRef.current = 0;
      prependAnchorRef.current = null;
      setShowScrollBottom(false);
    }
  }, [activeBotAgentId]);

  const scrollToBottom = useCallback((animated = false) => {
    prependAnchorRef.current = null;
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    scrollRef.current?.scrollToEnd?.({ animated });
  }, []);

  const firstBlockKey = blocks[0]?.key ?? null;
  const triggerLoadOlder = useCallback(async () => {
    if (!onLoadOlderHistory || !hasOlderHistory || loadingOlderHistory) return;
    const node = Platform.OS === "web" ? scrollRef.current?.getScrollableNode?.() : null;
    const prevScrollHeight =
      node && typeof node.scrollHeight === "number" && node.scrollHeight > 0
        ? node.scrollHeight
        : lastContentHeightRef.current;
    const prevScrollTop =
      node && typeof node.scrollTop === "number" ? node.scrollTop : lastScrollYRef.current;
    const capturedAnchor = {
      prevScrollHeight,
      prevScrollTop,
      prevFirstKey: firstBlockKey,
    };
    prependAnchorRef.current = capturedAnchor;
    isNearBottomRef.current = false;
    try {
      const added = await onLoadOlderHistory();
      lastAutoLoadAtRef.current = Date.now();
      if (!added) {
        if (prependAnchorRef.current === capturedAnchor) {
          prependAnchorRef.current = null;
        }
      } else {
        setTimeout(() => {
          if (prependAnchorRef.current === capturedAnchor) {
            prependAnchorRef.current = null;
          }
        }, 350);
      }
    } catch {
      if (prependAnchorRef.current === capturedAnchor) {
        prependAnchorRef.current = null;
      }
    }
  }, [firstBlockKey, hasOlderHistory, loadingOlderHistory, onLoadOlderHistory]);

  // Synchronously preserve viewport scroll position on Web/Desktop the instant prepended
  // older blocks enter the DOM so loading history never jumps to the very top.
  useLayoutEffect(() => {
    if (Platform.OS !== "web") return;
    const anchor = prependAnchorRef.current;
    if (!anchor || firstBlockKey === anchor.prevFirstKey) return;
    const node = scrollRef.current?.getScrollableNode?.();
    if (node && typeof node.scrollHeight === "number" && typeof node.scrollTop === "number") {
      const delta = node.scrollHeight - anchor.prevScrollHeight;
      if (delta > 0) {
        node.scrollTop = anchor.prevScrollTop + delta;
        lastScrollYRef.current = node.scrollTop;
        lastContentHeightRef.current = node.scrollHeight;
      }
      prependAnchorRef.current = null;
    }
  }, [blocks.length, firstBlockKey]);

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
      const prevY = lastScrollYRef.current;
      const nextY = ne.contentOffset.y;
      lastScrollYRef.current = nextY;
      const nextHeight = ne.contentSize.height;
      const prevHeight = lastContentHeightRef.current;
      lastContentHeightRef.current = nextHeight;
      const distFromBottom = nextHeight - (nextY + ne.layoutMeasurement.height);
      if (prependAnchorRef.current) return;
      // If content just grew while pinned to bottom (e.g. a new assistant reply arrived below
      // a DispatchCard before scrollToEnd ran), do NOT let the transient offset flip us out of
      // sticky-bottom mode!
      if (isNearBottomRef.current && !isUserDraggingRef.current && nextHeight > prevHeight + 8) {
        scrollRef.current?.scrollToEnd?.({ animated: false });
        return;
      }
      const near = distFromBottom < 96;
      isNearBottomRef.current = near;
      setShowScrollBottom((prev) => (prev === !near ? prev : !near));
      // Auto-load earlier history when actively scrolling upward into the top edge.
      if (
        hasOlderHistory &&
        !loadingOlderHistory &&
        initialSnappedAgentRef.current === activeBotAgentId &&
        !near &&
        prevY > 40 &&
        nextY <= 40 &&
        Date.now() - lastAutoLoadAtRef.current > 700
      ) {
        void triggerLoadOlder();
      }
    },
    [activeBotAgentId, hasOlderHistory, loadingOlderHistory, triggerLoadOlder],
  );

  // Instant non-animated snap to bottom on initial load & live streaming (zero top-to-bottom sweep!)
  const handleContentSizeChange = useCallback(
    (_w?: number, h?: number) => {
      const anchor = prependAnchorRef.current;
      if (anchor) {
        if (typeof h === "number" && h > anchor.prevScrollHeight + 2) {
          const delta = h - anchor.prevScrollHeight;
          const nextY = anchor.prevScrollTop + delta;
          scrollRef.current?.scrollTo?.({ y: nextY, animated: false });
          lastScrollYRef.current = nextY;
          lastContentHeightRef.current = h;
          prependAnchorRef.current = null;
        }
        return;
      }
      if (typeof h === "number" && h > 0) {
        lastContentHeightRef.current = h;
      }
      if (!hasMessages || isUserDraggingRef.current) return;
      if (initialSnappedAgentRef.current !== activeBotAgentId) {
        initialSnappedAgentRef.current = activeBotAgentId;
        scrollRef.current?.scrollToEnd?.({ animated: false });
        setShowScrollBottom(false);
        return;
      }
      if (isNearBottomRef.current) {
        scrollRef.current?.scrollToEnd?.({ animated: false });
        setShowScrollBottom(false);
      }
    },
    [activeBotAgentId, hasMessages],
  );

  // React Native Web's ScrollView.onContentSizeChange can miss async Markdown layout growth;
  // also snap cleanly whenever the tail block changes while pinned to bottom.
  const tailBlockSignature = useMemo(() => {
    const last = blocks[blocks.length - 1];
    if (!last) return "0";
    if (last.kind === "assistant" || last.kind === "user") {
      return `${blocks.length}:${last.key}:${last.text.length}`;
    }
    if (last.kind === "activity_group") {
      return `${blocks.length}:${last.key}:${last.items.length}:${last.sealed ? 1 : 0}`;
    }
    return `${blocks.length}:${last.key}:${last.data.status}`;
  }, [blocks]);

  useEffect(() => {
    if (
      !hasMessages ||
      isUserDraggingRef.current ||
      !isNearBottomRef.current ||
      prependAnchorRef.current
    ) {
      return;
    }
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            if (isNearBottomRef.current && !isUserDraggingRef.current) {
              scrollRef.current?.scrollToEnd?.({ animated: false });
            }
          })
        : null;
    const timer = setTimeout(() => {
      if (isNearBottomRef.current && !isUserDraggingRef.current) {
        scrollRef.current?.scrollToEnd?.({ animated: false });
      }
    }, 60);
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
      clearTimeout(timer);
    };
  }, [hasMessages, tailBlockSignature]);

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
  const drainingQueueRef = useRef(false);

  const activeComposeTargetId =
    replyQuote?.targetAgentId ??
    (isInboxView ? inboxTargetAgentId : null) ??
    activeBotAgentId;

  // Scope composer busy/queue behavior strictly to the ACTUAL target thread being addressed!
  // If `# anime_director` is running while you reply to idle `# hot_graphv3` or Inbox General,
  // it sends immediately in parallel instead of being blocked in a shared queue.
  const isTargetRunning = activeComposeTargetId
    ? runningAgentIds.has(activeComposeTargetId)
    : false;

  const enqueueFollowUp = useCallback(
    (
      text: string,
      targetAgentId?: string | null,
      targetThreadTitle?: string | null,
      meta?: { decisionBlockKey?: string; attachments?: ComposerAttachmentsPayload },
    ) => {
      const trimmed = text.trim();
      const attachments = meta?.attachments;
      if (!trimmed && !attachments) return;
      const displayLabel =
        trimmed ||
        (attachments?.images?.length
          ? `[${attachments.images.length} image(s)]`
          : attachments?.fileNames?.[0]
            ? `[${attachments.fileNames[0]}]`
            : "[Attachment]");
      if (meta?.decisionBlockKey) {
        markDecisionRead(meta.decisionBlockKey, true);
      } else {
        markLatestThreadDecisionRead(targetAgentId);
      }
      setQueuedItems((prev) => [
        ...prev,
        {
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text: trimmed || displayLabel,
          createdAt: Date.now(),
          ...(targetAgentId !== undefined ? { targetAgentId } : {}),
          ...(targetThreadTitle ? { targetThreadTitle } : {}),
          ...(attachments ? { attachments } : {}),
        },
      ]);
      toast.show(t("queueAddedToast"), { variant: "info" });
    },
    [markDecisionRead, markLatestThreadDecisionRead, t, toast],
  );

  const handleOpenImagePath = useCallback(
    (imgPath: string) => {
      onOpenFile?.({ path: imgPath });
    },
    [onOpenFile],
  );

  const allThreadContextItems = useMemo<ThreadContextOverviewItem[]>(() => {
    const liveUsageById = new Map<
      string,
      NonNullable<BotChatState["agent"]>["lastUsage"]
    >();
    if (chat.agent?.id && chat.agent.lastUsage) {
      liveUsageById.set(chat.agent.id, chat.agent.lastUsage);
    }
    if (unifiedSiblingFeeds) {
      for (const feed of unifiedSiblingFeeds) {
        if (feed.agent?.id && feed.agent.lastUsage) {
          liveUsageById.set(feed.agent.id, feed.agent.lastUsage);
        }
      }
    }
    const effectiveTargetId =
      isInboxView && inboxTargetAgentId
        ? inboxTargetAgentId
        : activeBotAgentId;
    const threads = availableThreads ?? [];
    if (threads.length === 0 && activeThread) {
      const merged = mergeLiveContextUsage(
        liveUsageById.get(activeThread.agentId),
        activeThread.contextUsage,
      );
      return [
        {
          agentId: activeThread.agentId,
          title:
            activeThread.threadKind === "general"
              ? t("threadGeneralLabel" as never)
              : activeThread.title || activeThread.projectName || "Thread",
          isGeneral: activeThread.threadKind === "general",
          isActive: true,
          isTarget: true,
          usage: merged,
        },
      ];
    }
    return threads.map((th) => {
      const isGeneral = th.threadKind === "general";
      return {
        agentId: th.agentId,
        title: isGeneral
          ? t("threadGeneralLabel" as never)
          : th.title || th.projectName || "Thread",
        isGeneral,
        isActive: th.agentId === activeBotAgentId,
        isTarget: th.agentId === effectiveTargetId,
        usage: mergeLiveContextUsage(liveUsageById.get(th.agentId), th.contextUsage),
      };
    });
  }, [
    activeBotAgentId,
    activeThread,
    availableThreads,
    chat.agent,
    inboxTargetAgentId,
    isInboxView,
    t,
    unifiedSiblingFeeds,
  ]);

  const contextTargetItem = useMemo<ThreadContextOverviewItem | null>(() => {
    return (
      allThreadContextItems.find((item) => item.isTarget) ??
      allThreadContextItems.find((item) => item.isActive) ??
      allThreadContextItems[0] ??
      null
    );
  }, [allThreadContextItems]);

  const receiptThreadKey = activeBotAgentId || botHostId;
  const [receipts, setReceipts] = useState<AnsweredReceipt[]>(() => {
    const fresh = pruneExpiredReceipts(receiptsMemoryCache.get(receiptThreadKey) ?? []);
    if (fresh.length === 0) receiptsMemoryCache.delete(receiptThreadKey);
    else receiptsMemoryCache.set(receiptThreadKey, fresh);
    return fresh;
  });

  const clearCurrentThreadReceipts = useCallback(() => {
    receiptsMemoryCache.delete(receiptThreadKey);
    setReceipts([]);
  }, [receiptThreadKey]);

  const handleComposerSend = useCallback(
    (
      text: string,
      targetAgentId?: string | null,
      meta?: { decisionBlockKey?: string; attachments?: ComposerAttachmentsPayload },
    ) => {
      clearCurrentThreadReceipts();
      if (meta?.decisionBlockKey) {
        markDecisionRead(meta.decisionBlockKey, true);
      } else {
        markLatestThreadDecisionRead(targetAgentId);
      }
      return onSend(text, targetAgentId, meta?.attachments);
    },
    [clearCurrentThreadReceipts, markDecisionRead, markLatestThreadDecisionRead, onSend],
  );

  const steerQueuedItem = useCallback(
    (id: string) => {
      setQueuePausedOnError(false);
      let target: QueuedFollowUp | undefined;
      setQueuedItems((prev) => {
        target = prev.find((q) => q.id === id);
        return prev.filter((q) => q.id !== id);
      });
      if (target && (target.text || target.attachments)) {
        void onSend(target.text, target.targetAgentId ?? null, target.attachments);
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

  // Per-target auto-drain: release the first queued item whose OWN destination thread is now idle
  useEffect(() => {
    if (queuedItems.length === 0 || queuePausedOnError || busy || drainingQueueRef.current) {
      return;
    }
    const readyIdx = queuedItems.findIndex((item) => {
      const destId = item.targetAgentId ?? activeBotAgentId;
      return !destId || !runningAgentIds.has(destId);
    });
    if (readyIdx < 0) return;

    const ready = queuedItems[readyIdx]!;
    const destId = ready.targetAgentId ?? activeBotAgentId;
    if (
      destId === activeBotAgentId &&
      (chat.error || chat.agent?.status === "error")
    ) {
      setQueuePausedOnError(true);
      return;
    }

    drainingQueueRef.current = true;
    setQueuedItems((prev) => prev.filter((q) => q.id !== ready.id));
    void Promise.resolve(
      onSend(ready.text, ready.targetAgentId ?? null, ready.attachments),
    ).finally(() => {
      drainingQueueRef.current = false;
    });
  }, [
    activeBotAgentId,
    busy,
    chat.agent?.status,
    chat.error,
    onSend,
    queuePausedOnError,
    queuedItems,
    runningAgentIds,
  ]);

  const sentHistory = useMemo(() => {
    const list: string[] = [];
    for (let i = chat.entries.length - 1; i >= 0 && list.length < 40; i--) {
      const item = chat.entries[i]?.item;
      if (item?.type === "user_message" && "text" in item && typeof item.text === "string") {
        const txt = stripInboxFeedContextBlock(item.text).trim();
        if (txt && !parseSystemWakeBanner(txt)) {
          if (list[list.length - 1] !== txt) list.push(txt);
        }
      }
    }
    return list;
  }, [chat.entries]);

  useEffect(() => {
    const fresh = pruneExpiredReceipts(receiptsMemoryCache.get(receiptThreadKey) ?? []);
    if (fresh.length === 0) receiptsMemoryCache.delete(receiptThreadKey);
    else receiptsMemoryCache.set(receiptThreadKey, fresh);
    setReceipts(fresh);
  }, [receiptThreadKey]);

  useEffect(() => {
    const delayMs = getNextReceiptExpiryDelayMs(receipts);
    if (delayMs === null) return;
    const timer = setTimeout(() => {
      setReceipts((prev) => {
        const next = pruneExpiredReceipts(prev);
        if (next.length === 0) receiptsMemoryCache.delete(receiptThreadKey);
        else receiptsMemoryCache.set(receiptThreadKey, next);
        return next;
      });
    }, delayMs + 25);
    return () => clearTimeout(timer);
  }, [receipts, receiptThreadKey]);

  useEffect(() => {
    if (pendingUserText) {
      clearCurrentThreadReceipts();
    }
  }, [clearCurrentThreadReceipts, pendingUserText]);

  const handleRespondWorkerPermissionWithReceipt = useCallback(
    async (
      worker: HubWorkerItem,
      perm: PendingPermissionLike,
      requestId: string,
      response: boolean | BotPermissionResponse,
    ) => {
      const res = await respondWorkerPermission(worker.hostId, worker.agentId, requestId, response);
      if (res.ok) {
        const summary = summarizePermissionReceipt(perm, response);
        const nextReceipt: AnsweredReceipt = {
          id: `${worker.agentId}:${requestId}`,
          title: `${worker.taskTitle} · ${summary.title}`,
          summary: summary.summary,
          decision: summary.decision,
          answeredAt: Date.now(),
        };
        setReceipts((prev) => {
          const updated = [
            ...pruneExpiredReceipts(prev).filter((r) => r.id !== nextReceipt.id),
            nextReceipt,
          ].slice(-20);
          receiptsMemoryCache.set(receiptThreadKey, updated);
          return updated;
        });
        onWorkerPermissionResponded?.();
      }
      return res;
    },
    [onWorkerPermissionResponded, receiptThreadKey, respondWorkerPermission],
  );

  // Auto-stick to bottom when a worker ask_user_question card arrives while user is near bottom
  const prevWorkerPermCountRef = useRef(0);
  useEffect(() => {
    const count = workerPendingPermissions.length;
    if (count > prevWorkerPermCountRef.current && isNearBottomRef.current) {
      setTimeout(() => {
        scrollRef.current?.scrollToEnd?.({ animated: true });
      }, 60);
    }
    prevWorkerPermCountRef.current = count;
  }, [workerPendingPermissions.length]);

  const handleRespondPermissionWithReceipt = useCallback(
    async (
      perm: PendingPermissionLike,
      requestId: string,
      response: boolean | BotPermissionResponse,
      targetAgentId?: string,
    ) => {
      const res =
        targetAgentId && targetAgentId !== activeBotAgentId && onRespondPermissionForAgent
          ? await onRespondPermissionForAgent(targetAgentId, requestId, response)
          : await chat.respondPermission(requestId, response);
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
          const updated = [
            ...pruneExpiredReceipts(prev).filter((r) => r.id !== requestId),
            nextReceipt,
          ].slice(-20);
          receiptsMemoryCache.set(receiptThreadKey, updated);
          return updated;
        });
      }
      return res;
    },
    [activeBotAgentId, chat, onRespondPermissionForAgent, receiptThreadKey],
  );

  const handleStopSpecificThread = useCallback(
    (agentId: string) => {
      if (agentId === activeBotAgentId) {
        void chat.stop();
        return;
      }
      if (onStopAgent) {
        void onStopAgent(agentId);
      }
    },
    [activeBotAgentId, chat, onStopAgent],
  );

  // Identity-stable row actions that always call the latest handlers (handleStopSpecificThread
  // changes with every `chat` snapshot; onSelectThread with every hub refresh).
  const timelineLatestRef = useRef({ onSelectThread, markDecisionRead, handleStopSpecificThread });
  useLayoutEffect(() => {
    timelineLatestRef.current = { onSelectThread, markDecisionRead, handleStopSpecificThread };
  });
  const timelineActions = useMemo<TimelineRowActions>(
    () => ({
      selectThread: (agentId) => timelineLatestRef.current.onSelectThread?.(agentId),
      toggleDecisionRead: (canonicalKey, read, rawFallbackKey) =>
        timelineLatestRef.current.markDecisionRead(canonicalKey, read, rawFallbackKey),
      stopThread: (agentId) => timelineLatestRef.current.handleStopSpecificThread(agentId),
      reply: (quote) => setReplyQuote(quote),
    }),
    [],
  );

  const handleStop = useCallback(() => {
    if (activeComposeTargetId && runningAgentIds.has(activeComposeTargetId)) {
      handleStopSpecificThread(activeComposeTargetId);
      return;
    }
    if (primaryIsRunning) {
      void chat.stop();
    }
    if (isUnifiedInbox && onStopAgent) {
      for (const feed of runningSiblingThreads) {
        void onStopAgent(feed.thread.agentId);
      }
    }
  }, [
    activeComposeTargetId,
    chat,
    handleStopSpecificThread,
    isUnifiedInbox,
    onStopAgent,
    primaryIsRunning,
    runningAgentIds,
    runningSiblingThreads,
  ]);

  const starters = useMemo(() => {
    if (isFocusedSubThread && focusedThreadTitle) {
      const proj = focusedThreadTitle;
      if (isNewUnlinkedProject) {
        return [
          {
            label: t("newProjectChipInit" as never),
            icon: "FolderPlus",
            prompt: `Call personal_bot_overview and read MEMORY.md first, then propose the best host and new repo directory for brand-new project "${proj}" and confirm with me before initializing its workspace.`,
          },
          {
            label: t("newProjectChipPlan" as never),
            icon: "ListChecks",
            prompt: `Let's plan brand-new project "${proj}" first before touching any files: ask me 1–2 concise scoping questions on goals/stack and propose a crisp first milestone.`,
          },
          {
            label: t("newProjectChipHosts" as never),
            icon: "Globe",
            prompt: `Call personal_bot_overview to list all connected hosts, existing project paths, and available machines so we can decide where to host "${proj}".`,
          },
        ];
      }
      return [
        {
          label: t("projectChipOverview" as never),
          icon: "Activity",
          prompt: `Call personal_bot_overview and summarize the live status, running workers, and next actions for "${proj}".`,
        },
        {
          label: t("projectChipWorkers" as never),
          icon: "Rocket",
          prompt: `Inspect active workers and latest replies for "${proj}" using personal_bot_overview and personal_bot_inspect_worker, and tell me if anything needs my input.`,
        },
        {
          label: t("projectChipCleanup" as never),
          icon: "Trash2",
          prompt: `Call personal_bot_overview({ includeLastReply: true }) focusing on "${proj}" and list any safe idle Agent Tab or Workspace cleanup candidates for my confirmation.`,
        },
      ];
    }
    return [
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
    ];
  }, [focusedThreadTitle, isFocusedSubThread, isNewUnlinkedProject, t]);

  const activeEmptyTasks = useMemo(
    () =>
      dispatchedWorkers.filter(
        (w) => w.status === "running" || w.status === "needs_input" || w.status === "failed",
      ),
    [dispatchedWorkers],
  );
  const visibleEmptyTasks = useMemo(
    () => (activeEmptyTasks.length > 0 ? activeEmptyTasks : dispatchedWorkers.slice(0, 3)),
    [activeEmptyTasks, dispatchedWorkers],
  );

  const hasActiveLiveWorkers = useMemo(
    () =>
      dispatchedWorkers.some((w) => w.status === "running" || w.status === "needs_input"),
    [dispatchedWorkers],
  );
  const showStatusPillRow =
    hasMessages &&
    (hasActiveLiveWorkers || unreadDecisionKeys.length > 0 || showScrollBottom);
  const darkSurface = isDarkSurfaceColor(theme.colors.surface0);

  const composerElement = (
    <View pointerEvents="box-none" style={{ width: "100%" }}>
      {hasMessages && hasActiveLiveWorkers ? (
        <LiveWorkerStrip
          mode="panel"
          expanded={workersExpanded}
          onToggleExpanded={() => setWorkersExpanded((v) => !v)}
          workers={dispatchedWorkers}
          theme={theme}
          t={t as unknown as (key: string) => string}
          onOpenWorker={onOpenWorker}
        />
      ) : null}

      <View
        pointerEvents="box-none"
        onLayout={(e) => {
          const h = Math.ceil(e.nativeEvent?.layout?.height ?? 0);
          if (h > 40 && Math.abs(h - bottomDockHeight) >= 4) {
            setBottomDockHeight(h);
          }
        }}
        style={{ width: "100%" }}
      >
        {showStatusPillRow ? (
          <View
            pointerEvents="box-none"
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginBottom: 8,
            }}
          >
            <View
              pointerEvents="box-none"
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
                flex: 1,
                minWidth: 0,
              }}
            >
              {hasActiveLiveWorkers ? (
                <LiveWorkerStrip
                  mode="pill"
                  expanded={workersExpanded}
                  onToggleExpanded={() => setWorkersExpanded((v) => !v)}
                  workers={dispatchedWorkers}
                  theme={theme}
                  t={t as unknown as (key: string) => string}
                  onOpenWorker={onOpenWorker}
                />
              ) : null}

              {unreadDecisionKeys.length > 0 ? (
                <View
                  style={[
                    {
                      flexDirection: "row",
                      alignItems: "center",
                      minHeight: 28,
                      paddingLeft: 10.5,
                      paddingRight: 5,
                      paddingVertical: 3.5,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: darkSurface
                        ? "rgba(245, 158, 11, 0.28)"
                        : "rgba(217, 119, 6, 0.26)",
                      backgroundColor: withColorAlpha(
                        theme.colors.surface2,
                        darkSurface ? 0.44 : 0.78,
                      ),
                      gap: 7,
                    },
                    Platform.OS === "web"
                      ? ({
                          backgroundImage: darkSurface
                            ? "linear-gradient(180deg, rgba(255, 255, 255, 0.045) 0%, transparent 62%)"
                            : "linear-gradient(180deg, rgba(255, 255, 255, 0.65) 0%, transparent 62%)",
                          backdropFilter: "blur(24px) saturate(170%)",
                          WebkitBackdropFilter: "blur(24px) saturate(170%)",
                          boxShadow: darkSurface
                            ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.12), 0 10px 28px -12px rgba(0, 0, 0, 0.56)"
                            : "inset 0 0.5px 0 rgba(255, 255, 255, 0.92), 0 8px 22px -10px rgba(15, 23, 42, 0.12)",
                        } as Record<string, unknown>)
                      : null,
                  ]}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 999,
                        backgroundColor: theme.colors.statusWarning,
                      }}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 11.5,
                        fontWeight: "500",
                      }}
                    >
                      {`${unreadDecisionKeys.length} ${t("decisionUnreadBannerSuffix" as never)}`}
                    </Text>
                  </View>
                  <View
                    style={{
                      width: 1,
                      height: 12,
                      backgroundColor: darkSurface
                        ? "rgba(255, 255, 255, 0.10)"
                        : "rgba(15, 23, 42, 0.12)",
                    }}
                  />
                  <Pressable
                    onPress={markAllDecisionsRead}
                    style={({ pressed }) => ({
                      paddingHorizontal: 7,
                      paddingVertical: 2.5,
                      borderRadius: 999,
                      backgroundColor: pressed
                        ? darkSurface
                          ? "rgba(255, 255, 255, 0.10)"
                          : "rgba(15, 23, 42, 0.08)"
                        : "transparent",
                    })}
                  >
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: "500",
                      }}
                    >
                      {t("decisionMarkAllReadAction" as never)}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>

            {showScrollBottom ? (
              <Pressable
                testID="scroll-to-bottom-button"
                onPress={() => scrollToBottom(true)}
                accessibilityLabel="Scroll to latest message"
                style={({ pressed }) => [
                  {
                    width: 28,
                    height: 28,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: darkSurface
                      ? "rgba(255, 255, 255, 0.09)"
                      : "rgba(15, 23, 42, 0.09)",
                    backgroundColor: withColorAlpha(
                      pressed ? theme.colors.surface2 : theme.colors.surface2,
                      darkSurface ? (pressed ? 0.62 : 0.46) : pressed ? 0.88 : 0.78,
                    ),
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  },
                  Platform.OS === "web"
                    ? ({
                        backdropFilter: "blur(24px) saturate(170%)",
                        WebkitBackdropFilter: "blur(24px) saturate(170%)",
                        boxShadow: darkSurface
                          ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.12), 0 8px 22px -8px rgba(0, 0, 0, 0.54)"
                          : "inset 0 0.5px 0 rgba(255, 255, 255, 0.90), 0 6px 18px -8px rgba(15, 23, 42, 0.12)",
                      } as Record<string, unknown>)
                    : null,
                ]}
              >
                <Icon name="ArrowDown" size={13.5} color={theme.colors.foreground} />
              </Pressable>
            ) : null}
          </View>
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
          style={[
            {
              marginBottom: 6,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: isDarkSurfaceColor(theme.colors.surface0)
                ? "rgba(255, 255, 255, 0.072)"
                : "rgba(15, 23, 42, 0.085)",
              backgroundColor: withColorAlpha(
                theme.colors.surface1,
                isDarkSurfaceColor(theme.colors.surface0) ? 0.56 : 0.74,
              ),
              paddingHorizontal: 10,
              paddingVertical: 5.5,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            },
            Platform.OS === "web"
              ? ({
                  backdropFilter: "blur(20px) saturate(160%)",
                  WebkitBackdropFilter: "blur(20px) saturate(160%)",
                  boxShadow: isDarkSurfaceColor(theme.colors.surface0)
                    ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.09)"
                    : "inset 0 0.5px 0 rgba(255, 255, 255, 0.88)",
                } as Record<string, unknown>)
              : null,
          ]}
        >
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="CornerUpLeft" size={12} color={theme.colors.foregroundMuted} />
            {replyQuote.targetThreadTitle ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 1.5,
                  borderRadius: 5,
                  backgroundColor: theme.colors.surface2,
                  flexShrink: 0,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "500" }}>
                  # {replyQuote.targetThreadTitle}
                </Text>
              </View>
            ) : null}
            <Text
              numberOfLines={1}
              style={{ flex: 1, minWidth: 0, color: theme.colors.foregroundMuted, fontSize: 12 }}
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
        isRunning={isTargetRunning}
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
        targetOptions={isInboxView ? inboxTargetOptions : undefined}
        selectedTargetId={isInboxView ? inboxTargetAgentId : undefined}
        recentTopicSuggestion={isInboxView ? recentFeedTopicOption : null}
        contextTargetItem={contextTargetItem}
        allThreadContextItems={allThreadContextItems}
        onSelectThread={onSelectThread}
        onSelectTarget={isInboxView ? setInboxTargetAgentId : undefined}
        placeholderOverride={
          isFocusedSubThread && focusedThreadTitle
            ? `${t("projectChatPlaceholder" as never)} #${focusedThreadTitle}...`
            : isInboxView && inboxTargetAgentId
              ? `${t("projectChatPlaceholder" as never)} #${inboxTargetOptions.find((o) => o.agentId === inboxTargetAgentId)?.label ?? ""}...`
              : undefined
        }
        onClearReplyQuote={() => setReplyQuote(null)}
        onSend={handleComposerSend}
        onQueue={enqueueFollowUp}
        onSteerFirstQueued={steerFirstQueued}
        onStop={handleStop}
        onSelectModel={onSelectModel}
        onSelectThinking={onSelectThinking}
      />
      </View>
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
            {isFocusedSubThread && focusedThreadTitle ? (
              <>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                  <Icon
                    name={activeThread?.threadKind === "project" ? "Hash" : "MessageSquare"}
                    size={compact ? 18 : 21}
                    color={theme.colors.accent}
                  />
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: compact ? 21 : 24,
                      fontWeight: "600",
                      letterSpacing: -0.3,
                    }}
                  >
                    {focusedThreadTitle}
                  </Text>
                </View>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    flexWrap: "wrap",
                    justifyContent: "center",
                    gap: 8,
                  }}
                >
                  {isNewUnlinkedProject ? (
                    <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "500" }}>
                      {t("newProjectUnlinkedHint" as never)}
                    </Text>
                  ) : (
                    <>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {botName}
                      </Text>
                      {hosts.map((h) => (
                        <View
                          key={h.serverId}
                          style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, opacity: 0.45 }}>
                            ·
                          </Text>
                          <View
                            style={{
                              width: 5.5,
                              height: 5.5,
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
                    </>
                  )}
                </View>
              </>
            ) : (
              <>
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
              </>
            )}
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

          {visibleEmptyTasks.length > 0 ? (
            <View style={{ gap: 6, paddingTop: 6 }}>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11.5,
                  textAlign: "center",
                }}
              >
                {activeEmptyTasks.length > 0
                  ? `${t("activeTasksOnlyPill" as never)} · ${activeEmptyTasks.length}`
                  : `${t("recentTasksPill" as never)} · ${visibleEmptyTasks.length}`}
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  justifyContent: "center",
                  gap: 6,
                }}
              >
                {visibleEmptyTasks.slice(0, 4).map((w) => {
                  const titleTrim = w.taskTitle.trim();
                  const wsTrim = w.workspaceName.trim();
                  const sameTitleAndWs =
                    !wsTrim ||
                    titleTrim.toLowerCase() === wsTrim.toLowerCase() ||
                    titleTrim.toLowerCase().includes(wsTrim.toLowerCase());
                  const metaSuffix = sameTitleAndWs
                    ? w.hostLabel
                    : `${w.hostLabel} · ${wsTrim}`;
                  return (
                    <Pressable
                      key={`${w.hostId}:${w.agentId}`}
                      onPress={() => onOpenWorker(w.hostId, w.agentId)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        maxWidth: "100%",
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
                          flexShrink: 0,
                          backgroundColor: resolveStatusColor(w.status, theme.colors),
                        }}
                      />
                      <Text
                        style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1 }}
                        numberOfLines={1}
                      >
                        {titleTrim}
                      </Text>
                      <Text
                        style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, flexShrink: 0 }}
                        numberOfLines={1}
                      >
                        {metaSuffix}
                      </Text>
                    </Pressable>
                  );
                })}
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
        position: "relative",
        paddingBottom: keyboardOverlap,
      }}
    >
      <ScrollView
        ref={scrollRef as never}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={120}
        onScroll={handleScroll as never}
        onScrollBeginDrag={() => {
          isUserDraggingRef.current = true;
        }}
        onScrollEndDrag={() => {
          isUserDraggingRef.current = false;
        }}
        onMomentumScrollEnd={() => {
          isUserDraggingRef.current = false;
        }}
        onContentSizeChange={handleContentSizeChange}
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: compact ? 14 : 28,
          paddingTop: compact ? 54 : 60,
          paddingBottom: bottomDockHeight + (compact ? 28 : 34),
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
          {hasMessages && (hasOlderHistory || loadingOlderHistory) && onLoadOlderHistory ? (
            <View
              style={{
                alignItems: "center",
                justifyContent: "center",
                paddingTop: 2,
                paddingBottom: 6,
              }}
            >
              <Pressable
                testID="pb-load-older-button"
                disabled={loadingOlderHistory}
                onPress={() => void triggerLoadOlder()}
                style={({ pressed }) => [
                  {
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 13,
                    paddingVertical: 6,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: darkSurface
                      ? "rgba(255, 255, 255, 0.10)"
                      : "rgba(15, 23, 42, 0.10)",
                    backgroundColor: withColorAlpha(
                      theme.colors.surface2,
                      darkSurface ? (pressed ? 0.62 : 0.44) : pressed ? 0.88 : 0.78,
                    ),
                    opacity: loadingOlderHistory ? 0.8 : 1,
                  },
                  Platform.OS === "web"
                    ? ({
                        backdropFilter: "blur(20px) saturate(160%)",
                        WebkitBackdropFilter: "blur(20px) saturate(160%)",
                        boxShadow: darkSurface
                          ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.10)"
                          : "inset 0 0.5px 0 rgba(255, 255, 255, 0.90)",
                      } as Record<string, unknown>)
                    : null,
                ]}
              >
                {loadingOlderHistory ? (
                  <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
                ) : (
                  <Icon name="ArrowUp" size={12.5} color={theme.colors.foregroundMuted} />
                )}
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: "500",
                  }}
                >
                  {loadingOlderHistory
                    ? t("loadingOlderMessagesHint" as never)
                    : t("loadOlderMessagesAction" as never)}
                </Text>
              </Pressable>
            </View>
          ) : hasMessages && hasLoadedOlderHistory ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingVertical: 6,
                opacity: 0.55,
              }}
            >
              <View
                style={{
                  flex: 1,
                  height: 1,
                  backgroundColor: theme.colors.border,
                }}
              />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                {t("historyStartDivider" as never)}
              </Text>
              <View
                style={{
                  flex: 1,
                  height: 1,
                  backgroundColor: theme.colors.border,
                }}
              />
            </View>
          ) : null}
          {blocks.map((block, blockIdx) => {
            const src = block.sourceThread;
            const isProjectOrigin = Boolean(isUnifiedInbox && src && src.threadKind !== "general");
            const originLabel = isProjectOrigin ? src?.projectName || src?.title || "" : "";
            const originIsProject = src?.threadKind === "project";
            const originAgentId = src && originLabel ? src.agentId : undefined;

            if (block.kind === "user") {
              const isSystemWake = Boolean(parseSystemWakeBanner(block.text));
              const ownerId = src?.agentId ?? activeBotAgentId;
              const resolvedImages = resolveUserBlockImages(
                block,
                ownerId,
                messageImages,
              );
              return (
                <TimelineUserRow
                  key={block.key}
                  actions={timelineActions}
                  text={block.text}
                  images={resolvedImages}
                  theme={theme}
                  typography={typography}
                  t={t}
                  compact={compact}
                  inlineMeta={isInboxView}
                  originLabel={isSystemWake ? undefined : originLabel || undefined}
                  originIsProject={originIsProject}
                  originAgentId={isSystemWake ? undefined : originAgentId}
                  onOpenImagePath={onOpenFile ? handleOpenImagePath : undefined}
                />
              );
            }
            if (block.kind === "assistant") {
              const decMeta = decisionMetaByKey.get(block.key);
              const isDecision = Boolean(decMeta);
              const isDecisionRead = decMeta
                ? isDecisionKeyRead(decMeta, block.key)
                : false;
              const ownerId = src?.agentId ?? activeBotAgentId ?? "";
              const isStreamingTailOfThread =
                isInboxView &&
                Boolean(ownerId && runningAgentIds.has(ownerId)) &&
                lastBlockByThread.get(ownerId)?.key === block.key;
              const replyToProjectThread = Boolean(
                isUnifiedInbox && src && src.threadKind !== "general",
              );
              return (
                <TimelineAssistantRow
                  key={block.key}
                  actions={timelineActions}
                  blockKey={block.key}
                  text={block.text}
                  theme={theme}
                  typography={typography}
                  t={t}
                  compact={compact}
                  bubbleMode={isInboxView}
                  isDecision={isDecision}
                  decisionRead={isDecisionRead}
                  decisionCanonicalKey={decMeta?.canonicalKey}
                  originLabel={originLabel || undefined}
                  originIsProject={originIsProject}
                  originAgentId={originAgentId}
                  wakeTag={block.attachedWakeTag}
                  attachedDispatches={block.attachedDispatches}
                  streaming={isStreamingTailOfThread}
                  stopAgentId={isStreamingTailOfThread && ownerId ? ownerId : undefined}
                  botHostId={botHostId}
                  entityIndex={effectiveEntityIndex}
                  onOpenAgent={onOpenWorker}
                  onOpenWorkspace={onOpenWorkspace}
                  onOpenFile={onOpenFile}
                  replyEnabled={block.text.trim().length > 0}
                  replyTargetAgentId={replyToProjectThread && src ? src.agentId : undefined}
                  replyTargetThreadTitle={replyToProjectThread ? originLabel : undefined}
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
                wakeKind={block.wakeKind}
                botHostId={botHostId}
                theme={theme}
                t={t}
                compact={compact}
                onOpenWorker={onOpenWorker}
              />
            );
          })}

          {pendingUserText &&
          !chat.entries.some(
            (e) =>
              e.item.type === "user_message" &&
              "text" in e.item &&
              typeof e.item.text === "string" &&
              stripInboxFeedContextBlock(e.item.text) === pendingUserText,
          ) &&
          !(unifiedSiblingFeeds ?? []).some((f) =>
            f.entries.some(
              (e) =>
                e.item.type === "user_message" &&
                "text" in e.item &&
                typeof e.item.text === "string" &&
                stripInboxFeedContextBlock(e.item.text) === pendingUserText,
            ),
          ) ? (
            (() => {
              const pendingThread =
                isInboxView && pendingUserTargetId && pendingUserTargetId !== activeBotAgentId
                  ? (availableThreads ?? []).find((th) => th.agentId === pendingUserTargetId)
                  : undefined;
              return (
                <UserMessageBlock
                  text={pendingUserText}
                  pendingImages={pendingUserImages ?? undefined}
                  theme={theme}
                  typography={typography}
                  t={t}
                  compact={compact}
                  pending
                  inlineMeta={isInboxView}
                  originLabel={
                    pendingThread
                      ? pendingThread.projectName || pendingThread.title || undefined
                      : undefined
                  }
                  originIsProject={pendingThread?.threadKind === "project"}
                />
              );
            })()
          ) : null}

          {isInboxView && runningThreadsList.length > 0 ? (
            runningThreadsList
              .filter((rt) => lastBlockByThread.get(rt.agentId)?.kind !== "assistant")
              .map((rt) => (
                <AssistantMessageBlock
                  key={`inbox-streaming-${rt.agentId}`}
                  text=""
                  theme={theme}
                  typography={typography}
                  t={t}
                  compact={compact}
                  bubbleMode
                  originLabel={rt.isGeneral ? undefined : rt.label}
                  originIsProject={!rt.isGeneral}
                  onPressOrigin={rt.isGeneral ? undefined : () => onSelectThread?.(rt.agentId)}
                  streaming
                  onStopStreaming={() => handleStopSpecificThread(rt.agentId)}
                />
              ))
          ) : isRunning || pendingUserText ? (
            <View
              testID="op-thinking-streaming"
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 7,
                paddingTop: 2,
              }}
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

          {aggregatedPermissions.map(({ agentId: permAgentId, threadTitle, perm }) => (
            <View key={`${permAgentId}:${perm.id}`} style={{ gap: 4 }}>
              {isUnifiedInbox && threadTitle ? (
                <Text
                  style={{
                    color: theme.colors.accent,
                    fontSize: 11,
                    fontWeight: "500",
                    paddingLeft: 4,
                  }}
                >
                  # {threadTitle}
                </Text>
              ) : null}
              <PermissionRequestCard
                perm={perm as unknown as PendingPermissionLike}
                theme={theme}
                t={t as unknown as (key: string) => string}
                onRespond={(reqId, resp) =>
                  handleRespondPermissionWithReceipt(
                    perm as unknown as PendingPermissionLike,
                    reqId,
                    resp,
                    permAgentId,
                  )
                }
              />
            </View>
          ))}

          {workerPendingPermissions.map(({ worker, perm }) => {
            const matchedProjectThread =
              isUnifiedInbox && worker.projectName
                ? (availableThreads ?? []).find(
                    (th) =>
                      th.threadKind === "project" &&
                      (th.projectName ?? "").trim().toLowerCase() ===
                        worker.projectName!.trim().toLowerCase(),
                  )
                : undefined;
            const providerKey = worker.provider.split("/")[0] || worker.provider;
            return (
              <View key={`worker-perm:${worker.hostId}:${worker.agentId}:${perm.id}`}>
                <PermissionRequestCard
                  perm={perm}
                  theme={theme}
                  t={t as unknown as (key: string) => string}
                  headerSlot={
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        flexWrap: "wrap",
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 6,
                          flexShrink: 1,
                          minWidth: 0,
                          flexWrap: "wrap",
                        }}
                      >
                        {isUnifiedInbox && worker.projectName ? (
                          <Pressable
                            onPress={
                              matchedProjectThread && onSelectThread
                                ? () => onSelectThread(matchedProjectThread.agentId)
                                : undefined
                            }
                            style={({ pressed }) => ({
                              opacity: pressed ? 0.72 : 1,
                            })}
                          >
                            <Text
                              style={{
                                color: theme.colors.accent,
                                fontSize: 11.5,
                                fontWeight: "600",
                              }}
                              numberOfLines={1}
                            >
                              # {worker.projectName}
                            </Text>
                          </Pressable>
                        ) : null}
                        <Pressable
                          onPress={() => onOpenWorker(worker.hostId, worker.agentId)}
                          style={({ pressed }) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            paddingHorizontal: 7,
                            paddingVertical: 2.5,
                            borderRadius: 999,
                            backgroundColor: pressed
                              ? theme.colors.surface2
                              : darkSurface
                                ? "rgba(255, 255, 255, 0.06)"
                                : "rgba(15, 23, 42, 0.05)",
                            maxWidth: 260,
                          })}
                        >
                          {providerKey ? (
                            <ProviderIcon
                              provider={providerKey}
                              hostId={worker.hostId}
                              size={12}
                              color={theme.colors.foregroundMuted}
                            />
                          ) : null}
                          <Text
                            style={{
                              color: theme.colors.foreground,
                              fontSize: 11.5,
                              fontWeight: "500",
                              flexShrink: 1,
                            }}
                            numberOfLines={1}
                          >
                            {worker.taskTitle}
                          </Text>
                          <Icon
                            name="ArrowUpRight"
                            size={11}
                            color={theme.colors.foregroundMuted}
                          />
                        </Pressable>
                      </View>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 5,
                        }}
                      >
                        <View
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 999,
                            backgroundColor: theme.colors.statusWarning,
                          }}
                        />
                        <Text
                          style={{
                            color: theme.colors.statusWarning,
                            fontSize: 11,
                            fontWeight: "600",
                          }}
                        >
                          {formatStatusLabel("needs_input", t)}
                        </Text>
                      </View>
                    </View>
                  }
                  onRespond={(reqId, resp) =>
                    handleRespondWorkerPermissionWithReceipt(worker, perm, reqId, resp)
                  }
                />
              </View>
            );
          })}

          <AnsweredReceiptsRow
            receipts={receipts}
            theme={theme}
            t={t as unknown as (key: string) => string}
            onDismiss={clearCurrentThreadReceipts}
          />
        </View>
      </ScrollView>

      {/* Floating bottom composer dock overlaid on ScrollView (zero dead-black cutoff band) */}
      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: keyboardOverlap,
          paddingHorizontal: compact ? 14 : 28,
          paddingTop: 8,
          paddingBottom: keyboardOverlap > 0 ? 8 : compact ? 14 : 18,
          alignItems: "center",
          zIndex: 30,
          overflow: "visible",
        }}
      >
        {Platform.OS === "web" ? (
          <View
            pointerEvents="none"
            style={
              {
                position: "absolute",
                left: 0,
                right: 0,
                bottom: 0,
                height: compact ? 84 : 104,
                backgroundImage: `linear-gradient(to top, ${withColorAlpha(theme.colors.surface0, 0.86)} 0%, ${withColorAlpha(theme.colors.surface0, 0.42)} 54%, rgba(0, 0, 0, 0) 100%)`,
              } as Record<string, unknown>
            }
          />
        ) : null}
        <View
          pointerEvents="box-none"
          style={{ width: "100%", maxWidth: typography.contentMaxWidth }}
        >
          {composerElement}
        </View>
      </View>
    </View>
  );
}
