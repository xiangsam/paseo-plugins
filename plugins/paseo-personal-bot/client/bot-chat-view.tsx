import { type PluginScreenProps, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ProviderIcon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, Text, View } from "react-native";
import {
  type DispatchCardData,
  DispatchCardDataSchema,
  type HubHostItem,
  type HubWorkerItem,
  PERSONAL_BOT_CARD_KIND,
} from "../shared/contracts";
import { formatStatusLabel, resolveStatusColor } from "./dispatch-card";
import { MarkdownView } from "./markdown";
import {
  formatShortModelLabel,
  type ModelChoice,
  ModelPickerPanel,
  type ThinkingChoice,
  ThinkingPickerPanel,
  useHostModels,
} from "./model-picker";
import { messages } from "./translations";
import type { BotChatEntry, BotChatState } from "./use-bot-chat";

type PluginTheme = PluginScreenProps["theme"];
type TranslateFn = ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"];

interface BotChatViewProps {
  theme: PluginTheme;
  compact: boolean;
  botName: string;
  botHostId: string;
  configuredProvider: string;
  configuredThinkingOptionId: string;
  pendingUserText: string | null;
  hosts: HubHostItem[];
  dispatchedWorkers: HubWorkerItem[];
  chat: BotChatState;
  prompt: string;
  busy: boolean;
  onChangePrompt: (text: string) => void;
  onSend: (overrideText?: string) => void;
  onSelectModel: (choice: ModelChoice) => void;
  onSelectThinking: (choice: ThinkingChoice) => void;
  onOpenWorker: (hostId: string, agentId: string) => void;
}

function formatToolDisplay(
  name: string,
  t: TranslateFn,
): { label: string; icon: string } {
  switch (name) {
    case "personal_bot_overview":
      return { label: t("toolInspectOverview"), icon: "Globe" };
    case "personal_bot_dispatch":
      return { label: t("toolDispatchWorker"), icon: "Rocket" };
    case "personal_bot_inspect_worker":
      return { label: t("toolInspectWorker"), icon: "Search" };
    case "personal_bot_message_worker":
      return { label: t("toolMessageWorker"), icon: "MessageSquare" };
    case "personal_bot_archive_agent":
      return { label: t("toolArchiveAgent"), icon: "Archive" };
    case "personal_bot_archive_workspace":
      return { label: t("toolArchiveWorkspace"), icon: "Trash2" };
    case "personal_bot_approve_worker":
      return { label: t("toolApproveWorker"), icon: "ShieldCheck" };
    case "personal_bot_memory_read":
      return { label: t("toolMemoryRead"), icon: "BookOpen" };
    case "personal_bot_memory_update":
      return { label: t("toolMemoryUpdate"), icon: "Bookmark" };
    default:
      return { label: name, icon: "Wrench" };
  }
}

function ReasoningRow({ text, theme }: { text: string; theme: PluginTheme }) {
  const [expanded, setExpanded] = useState(false);
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const preview = lines[lines.length - 1] ?? text;

  return (
    <Pressable
      onPress={() => setExpanded((v) => !v)}
      style={{
        alignSelf: "stretch",
        paddingVertical: 2,
        gap: 4,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          opacity: expanded ? 0.82 : 0.58,
        }}
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={12}
          color={theme.colors.foregroundMuted}
        />
        <Text
          numberOfLines={expanded ? undefined : 1}
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12.5,
            lineHeight: 18,
            flex: 1,
          }}
        >
          {expanded ? text : preview}
        </Text>
      </View>
    </Pressable>
  );
}

function ToolCallRow({
  name,
  status,
  theme,
  t,
}: {
  name: string;
  status: string;
  theme: PluginTheme;
  t: TranslateFn;
}) {
  const isRunning = status === "running";
  const isError = status === "failed" || status === "canceled";
  const { label, icon } = formatToolDisplay(name, t);
  const statusColor = isRunning
    ? theme.colors.accent
    : isError
      ? theme.colors.statusDanger
      : theme.colors.foregroundMuted;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        paddingVertical: 2,
        alignSelf: "flex-start",
        opacity: isRunning ? 0.92 : 0.72,
      }}
    >
      <Icon
        name={isError ? "AlertCircle" : icon}
        size={12.5}
        color={statusColor}
      />
      <Text
        style={{
          color: isError ? theme.colors.statusDanger : theme.colors.foregroundMuted,
          fontSize: 12.5,
          fontWeight: "500",
        }}
        numberOfLines={1}
      >
        {label}
      </Text>
      {!isRunning && !isError ? (
        <Icon name="Check" size={11} color={theme.colors.statusSuccess} />
      ) : null}
    </View>
  );
}

function renderEntry(
  entry: BotChatEntry,
  index: number,
  theme: PluginTheme,
  botHostId: string,
  t: TranslateFn,
  onOpenWorker: (hostId: string, agentId: string) => void,
) {
  const item = entry.item;

  if (item.type === "user_message") {
    const text = "text" in item && typeof item.text === "string" ? item.text : "";
    if (!text.trim()) return null;

    // Render auto-wake system prompts as a sleek compact event strip instead of a user bubble
    if (text.startsWith("[Worker Event · Auto-Report]")) {
      const firstLine = text.split("\n")[0]?.replace("[Worker Event · Auto-Report]", "").trim();
      return (
        <View
          key={`wake-${entry.seqStart}-${index}`}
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
          <Icon name="Bell" size={12.5} color={theme.colors.accent} />
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12,
              flex: 1,
            }}
            numberOfLines={1}
          >
            {t("autoWakeBannerLabel")} · {firstLine}
          </Text>
        </View>
      );
    }

    // Match native Paseo Workspace full-width left-aligned user prompt card
    return (
      <View
        key={`u-${entry.seqStart}-${index}`}
        style={{
          width: "100%",
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          paddingHorizontal: 14,
          paddingVertical: 11,
        }}
      >
        <Text
          selectable
          style={{
            color: theme.colors.foreground,
            fontSize: 14,
            lineHeight: 22,
          }}
        >
          {text}
        </Text>
      </View>
    );
  }

  if (item.type === "assistant_message") {
    const text = "text" in item && typeof item.text === "string" ? item.text : "";
    if (!text.trim()) return null;
    return (
      <View
        key={`a-${entry.seqStart}-${index}`}
        style={{
          alignSelf: "flex-start",
          width: "100%",
          paddingVertical: 2,
        }}
      >
        <MarkdownView text={text} theme={theme} />
      </View>
    );
  }

  if (item.type === "reasoning") {
    const text = "text" in item && typeof item.text === "string" ? item.text.trim() : "";
    if (!text) return null;
    return <ReasoningRow key={`r-${entry.seqStart}-${index}`} text={text} theme={theme} />;
  }

  if (item.type === "tool_call") {
    const name = "name" in item && typeof item.name === "string" ? item.name : "tool";
    const status = "status" in item && typeof item.status === "string" ? item.status : "completed";
    return (
      <ToolCallRow
        key={`t-${entry.seqStart}-${index}`}
        name={name}
        status={status}
        theme={theme}
        t={t}
      />
    );
  }

  if (item.type === "plugin" && "kind" in item && item.kind === PERSONAL_BOT_CARD_KIND) {
    const parsed = DispatchCardDataSchema.safeParse("data" in item ? item.data : null);
    if (!parsed.success) return null;
    const data: DispatchCardData = parsed.data;
    const statusColor = resolveStatusColor(data.status, theme.colors);
    return (
      <Pressable
        key={`p-${entry.seqStart}-${index}`}
        onPress={() => onOpenWorker(data.hostId || botHostId, data.agentId)}
        style={({ pressed }) => ({
          borderRadius: 12,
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
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Sparkles" size={12} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
              {t("cardHeader")}
            </Text>
          </View>
          <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
        </View>
        <Text
          style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }}
          numberOfLines={2}
        >
          {data.taskTitle}
        </Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View
            style={{
              flex: 1,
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
            >
              {data.hostLabel ? `${data.hostLabel} · ${data.workspaceName}` : data.workspaceName}
            </Text>
          </View>
          <View
            style={{
              flex: 1,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              paddingHorizontal: 10,
              paddingVertical: 6,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
              {t("statusLabel")}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 999,
                  backgroundColor: statusColor,
                }}
              />
              <Text
                style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500" }}
                numberOfLines={1}
              >
                {formatStatusLabel(data.status, t)}
              </Text>
            </View>
          </View>
        </View>
        {data.summary ? (
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12,
              lineHeight: 18,
            }}
            numberOfLines={3}
          >
            {data.summary}
          </Text>
        ) : null}
      </Pressable>
    );
  }

  return null;
}

export function BotChatView({
  theme,
  compact,
  botName,
  botHostId,
  configuredProvider,
  configuredThinkingOptionId,
  pendingUserText,
  hosts,
  dispatchedWorkers,
  chat,
  prompt,
  busy,
  onChangePrompt,
  onSend,
  onSelectModel,
  onSelectThinking,
  onOpenWorker,
}: BotChatViewProps) {
  const { t } = useTranslation(messages);
  const [composerFocused, setComposerFocused] = useState(false);
  const [openMenu, setOpenMenu] = useState<"none" | "model" | "thinking">("none");
  const scrollRef = useRef<{ scrollToEnd?: (opts?: { animated?: boolean }) => void } | null>(null);
  const hostModels = useHostModels(botHostId);

  const isRunning =
    chat.agent?.status === "running" || chat.agent?.status === "initializing";
  const pendingPermissions = chat.agent?.pendingPermissions ?? [];
  const hasMessages =
    chat.entries.length > 0 ||
    Boolean(pendingUserText) ||
    isRunning ||
    pendingPermissions.length > 0;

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

  useEffect(() => {
    if (chat.entries.length > 0) {
      const timer = setTimeout(() => {
        scrollRef.current?.scrollToEnd?.({ animated: true });
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [chat.entries.length, isRunning]);

  const handleKeyPress = useCallback(
    (event: { nativeEvent?: { key?: string; shiftKey?: boolean }; preventDefault?: () => void }) => {
      if (Platform.OS !== "web") return;
      if (event.nativeEvent?.key === "Enter" && !event.nativeEvent?.shiftKey) {
        event.preventDefault?.();
        if (!busy && prompt.trim().length > 0) {
          onSend();
        }
      }
    },
    [busy, onSend, prompt],
  );

  const starters = [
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
        "Call personal_bot_overview and list all stale/idle workspaces across all hosts in a clean Markdown table so I can decide which ones to archive.",
    },
    {
      label: t("chipWorkers"),
      icon: "Rocket",
      prompt:
        "Inspect my hosts and projects with personal_bot_overview first, then ask me which project/workspace and task you should dispatch a worker agent to.",
    },
  ];

  const inputWebReset =
    Platform.OS === "web"
      ? ({
          outlineStyle: "none",
          outlineWidth: 0,
          boxShadow: "none",
          resize: "none",
        } as Record<string, unknown>)
      : null;

  // Desktop/Web: native-style floating 2-column popover anchored directly above the composer pill (zero layout shift!)
  // Compact/Mobile: native Paseo bottom sheet Modal filling 100% height with zero dead space
  const useFloatingPopover = Platform.OS === "web" && !compact;

  const pickerModals = !useFloatingPopover ? (
    <>
      <Modal
        title={t("modelModalTitle")}
        icon={<Icon name="Sparkles" size={16} color={theme.colors.accent} />}
        open={openMenu === "model"}
        onOpenChange={(open) => {
          if (!open) setOpenMenu("none");
        }}
      >
        <Modal.Content
          scrollable={false}
          style={{ flex: 1, padding: 0 }}
          contentContainerStyle={{ flex: 1, padding: 0, gap: 0 }}
        >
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
              onSelectModel(choice);
            }}
          />
        </Modal.Content>
      </Modal>

      <Modal
        title={t("thinkingModalTitle")}
        icon={<Icon name="Sparkles" size={16} color={theme.colors.accent} />}
        open={openMenu === "thinking" && thinkingOptions.length > 0}
        onOpenChange={(open) => {
          if (!open) setOpenMenu("none");
        }}
      >
        <Modal.Content
          scrollable={false}
          style={{ padding: 0 }}
          contentContainerStyle={{ padding: 0, gap: 0 }}
        >
          <ThinkingPickerPanel
            theme={theme}
            options={thinkingOptions}
            currentId={currentThinkingId}
            variant="modal"
            onClose={() => setOpenMenu("none")}
            onSelect={(opt) => {
              setOpenMenu("none");
              onSelectThinking(opt);
            }}
          />
        </Modal.Content>
      </Modal>
    </>
  ) : null;

  const composer = (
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
          borderRadius: 16,
          borderWidth: 1,
          borderColor: composerFocused ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          paddingHorizontal: 14,
          paddingTop: 12,
          paddingBottom: 10,
          gap: 10,
        }}
      >
        <TextInput
          value={prompt}
          onChangeText={onChangePrompt}
          onFocus={() => setComposerFocused(true)}
          onBlur={() => setComposerFocused(false)}
          onKeyPress={handleKeyPress as never}
          placeholder={t("quickDispatchPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          {...(Platform.OS === "web"
            ? ({ dataSet: { composerInput: "1" } } as Record<string, unknown>)
            : {})}
          style={[
            {
              minHeight: hasMessages ? 38 : 64,
              maxHeight: 180,
              color: theme.colors.foreground,
              fontSize: 14,
              lineHeight: 21,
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
          {/* Left native-style glass pills: Provider/Model + Thinking effort */}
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
              disabled={busy}
              onPress={() => setOpenMenu((m) => (m === "model" ? "none" : "model"))}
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
                <ProviderIcon
                  provider={activeProvider}
                  hostId={botHostId}
                  size={13}
                  color={theme.colors.foreground}
                />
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
                disabled={busy}
                onPress={() =>
                  setOpenMenu((m) => (m === "thinking" ? "none" : "thinking"))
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
                <Icon name="Sparkles" size={11} color={theme.colors.foregroundMuted} />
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
            {isRunning ? (
              <Pressable
                onPress={() => void chat.stop()}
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
                disabled={busy || prompt.trim().length === 0}
                onPress={() => onSend()}
                style={({ pressed }) => ({
                  width: 30,
                  height: 30,
                  borderRadius: 999,
                  backgroundColor:
                    busy || prompt.trim().length === 0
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
                    busy || prompt.trim().length === 0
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

  // Clean Alma-style centered welcome state when conversation has no messages yet
  if (!hasMessages) {
    return (
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingHorizontal: compact ? 16 : 32,
          paddingBottom: compact ? 20 : 40,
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

          {composer}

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
        {pickerModals}
      </KeyboardAvoidingView>
    );
  }

  // Full-height native-aligned Workspace chat canvas with pinned bottom composer
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={{ flex: 1 }}
    >
      <ScrollView
        ref={scrollRef as never}
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: compact ? 14 : 28,
          paddingTop: 18,
          paddingBottom: 24,
          alignItems: "center",
        }}
      >
        <View style={{ width: "100%", maxWidth: 760, gap: 12 }}>
          {chat.entries.map((entry, idx) =>
            renderEntry(entry, idx, theme, botHostId, t, onOpenWorker),
          )}

          {pendingUserText &&
          !chat.entries.some(
            (e) =>
              e.item.type === "user_message" &&
              "text" in e.item &&
              e.item.text === pendingUserText,
          ) ? (
            <View
              style={{
                width: "100%",
                borderRadius: 12,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                paddingHorizontal: 14,
                paddingVertical: 11,
                opacity: 0.85,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 14,
                  lineHeight: 22,
                }}
              >
                {pendingUserText}
              </Text>
            </View>
          ) : null}

          {isRunning || pendingUserText ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingTop: 2 }}>
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 999,
                  backgroundColor: theme.colors.accent,
                }}
              />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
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
            <View
              key={perm.id}
              style={{
                borderRadius: 12,
                borderWidth: 1,
                borderColor: theme.colors.statusWarning,
                backgroundColor: theme.colors.surface1,
                padding: 12,
                gap: 10,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {t("permissionRequired")}: {perm.title || perm.name}
              </Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable
                  onPress={() => void chat.respondPermission(perm.id, true)}
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 6,
                    borderRadius: 999,
                    backgroundColor: theme.colors.accent,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.accentForeground,
                      fontSize: 12,
                      fontWeight: "600",
                    }}
                  >
                    {t("allow")}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => void chat.respondPermission(perm.id, false)}
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 6,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {t("deny")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      </ScrollView>

      {/* Pinned bottom composer */}
      <View
        style={{
          paddingHorizontal: compact ? 14 : 28,
          paddingTop: 8,
          paddingBottom: compact ? 14 : 18,
          alignItems: "center",
          zIndex: 30,
          overflow: "visible",
        }}
      >
        <View style={{ width: "100%", maxWidth: 760 }}>{composer}</View>
      </View>
      {pickerModals}
    </KeyboardAvoidingView>
  );
}
