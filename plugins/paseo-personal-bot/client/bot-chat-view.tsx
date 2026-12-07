import {
  type PluginScreenProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  DispatchCardDataSchema,
  PERSONAL_BOT_CARD_KIND,
  type DispatchCardData,
  type HubHostItem,
  type HubWorkerItem,
} from "../shared/contracts";
import { formatStatusLabel, resolveStatusColor } from "./dispatch-card";
import { MarkdownView } from "./markdown";
import {
  formatShortModelLabel,
  ModelPickerPanel,
  type ModelChoice,
} from "./model-picker";
import { messages } from "./translations";
import type { BotChatEntry, BotChatState } from "./use-bot-chat";

type PluginTheme = PluginScreenProps["theme"];

interface BotChatViewProps {
  theme: PluginTheme;
  compact: boolean;
  botName: string;
  botHostId: string;
  configuredProvider: string;
  pendingUserText: string | null;
  hosts: HubHostItem[];
  dispatchedWorkers: HubWorkerItem[];
  chat: BotChatState;
  prompt: string;
  busy: boolean;
  onChangePrompt: (text: string) => void;
  onSend: (overrideText?: string) => void;
  onSelectModel: (choice: ModelChoice) => void;
  onOpenWorker: (hostId: string, agentId: string) => void;
}

function renderEntry(
  entry: BotChatEntry,
  index: number,
  theme: PluginTheme,
  botHostId: string,
  t: ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"],
  onOpenWorker: (hostId: string, agentId: string) => void,
) {
  const item = entry.item;

  if (item.type === "user_message") {
    const text = "text" in item && typeof item.text === "string" ? item.text : "";
    if (!text.trim()) return null;
    return (
      <View
        key={`u-${entry.seqStart}-${index}`}
        style={{
          alignSelf: "flex-end",
          maxWidth: "82%",
          borderRadius: 16,
          borderBottomRightRadius: 4,
          backgroundColor: theme.colors.surface2,
          paddingHorizontal: 14,
          paddingVertical: 10,
        }}
      >
        <Text
          selectable
          style={{
            color: theme.colors.foreground,
            fontSize: 14,
            lineHeight: 21,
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
    const lastLine = text.split("\n").filter((l) => l.trim()).pop() ?? text;
    return (
      <View
        key={`r-${entry.seqStart}-${index}`}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          opacity: 0.62,
          paddingVertical: 1,
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12.5,
            flex: 1,
          }}
        >
          {lastLine}
        </Text>
      </View>
    );
  }

  if (item.type === "tool_call") {
    const name = "name" in item && typeof item.name === "string" ? item.name : "tool";
    const status = "status" in item && typeof item.status === "string" ? item.status : "completed";
    const isRunning = status === "running";
    const isError = status === "failed" || status === "canceled";
    const dotColor = isRunning
      ? theme.colors.accent
      : isError
        ? theme.colors.statusDanger
        : theme.colors.statusSuccess;
    return (
      <View
        key={`t-${entry.seqStart}-${index}`}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          paddingVertical: 2,
          alignSelf: "flex-start",
        }}
      >
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 999,
            backgroundColor: dotColor,
          }}
        />
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            fontWeight: "500",
          }}
          numberOfLines={1}
        >
          {name}
        </Text>
      </View>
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
  pendingUserText,
  hosts,
  dispatchedWorkers,
  chat,
  prompt,
  busy,
  onChangePrompt,
  onSend,
  onSelectModel,
  onOpenWorker,
}: BotChatViewProps) {
  const { t } = useTranslation(messages);
  const [composerFocused, setComposerFocused] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const scrollRef = useRef<{ scrollToEnd?: (opts?: { animated?: boolean }) => void } | null>(null);

  const isRunning =
    chat.agent?.status === "running" || chat.agent?.status === "initializing";
  const pendingPermissions = chat.agent?.pendingPermissions ?? [];
  const hasMessages =
    chat.entries.length > 0 ||
    Boolean(pendingUserText) ||
    isRunning ||
    pendingPermissions.length > 0;

  const currentModelSpec = chat.agent?.model
    ? `${chat.agent.provider}/${chat.agent.model}`
    : chat.agent?.provider || configuredProvider;
  const currentModelLabel = chat.agent?.provider
    ? formatShortModelLabel(chat.agent.provider, chat.agent.model)
    : configuredProvider
      ? formatShortModelLabel(
          configuredProvider.split("/")[0],
          configuredProvider.includes("/")
            ? configuredProvider.slice(configuredProvider.indexOf("/") + 1)
            : null,
        )
      : formatShortModelLabel(null, null);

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
      icon: "Activity",
      prompt:
        "Call personal_bot_overview and inspect every active worker across all hosts with personal_bot_inspect_worker, then report their current status.",
    },
  ] as const;

  const composer = (
    <View style={{ width: "100%", gap: 8 }}>
      {modelPickerOpen ? (
        <ModelPickerPanel
          theme={theme}
          hostId={botHostId}
          currentSpec={currentModelSpec}
          onClose={() => setModelPickerOpen(false)}
          onSelect={(choice) => {
            setModelPickerOpen(false);
            onSelectModel(choice);
          }}
        />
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
        gap: 8,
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
          ? ({
              dataSet: { composerInput: "1" },
            } as Record<string, unknown>)
          : {})}
        style={[
          {
            minHeight: hasMessages ? 44 : 58,
            maxHeight: 180,
            color: theme.colors.foreground,
            fontSize: 14,
            lineHeight: 20,
            borderWidth: 0,
            backgroundColor: "transparent",
          },
          Platform.OS === "web"
            ? ({ outlineStyle: "none", outlineWidth: 0, boxShadow: "none" } as Record<string, unknown>)
            : null,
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
        <Pressable
          disabled={busy}
          onPress={() => setModelPickerOpen((v) => !v)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 9,
            paddingVertical: 4,
            borderRadius: 8,
            backgroundColor:
              modelPickerOpen || pressed ? theme.colors.surface2 : "transparent",
            maxWidth: "72%",
          })}
        >
          <Text
            style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
            numberOfLines={1}
          >
            {currentModelLabel}
          </Text>
          <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {isRunning ? (
            <Pressable
              onPress={() => void chat.stop()}
              style={({ pressed }) => ({
                width: 30,
                height: 30,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: theme.colors.statusDanger,
                opacity: pressed ? 0.75 : 0.88,
              })}
            >
              <Icon name="Square" size={11} color="#ffffff" />
            </Pressable>
          ) : null}

          <Pressable
            disabled={busy || prompt.trim().length === 0}
            onPress={() => onSend()}
            style={({ pressed }) => ({
              width: 30,
              height: 30,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor:
                prompt.trim().length > 0 ? theme.colors.accent : theme.colors.surface2,
              opacity: busy ? 0.5 : pressed ? 0.85 : 1,
            })}
          >
            <Icon
              name="ArrowUp"
              size={14}
              color={
                prompt.trim().length > 0
                  ? theme.colors.accentForeground
                  : theme.colors.foregroundMuted
              }
            />
          </Pressable>
        </View>
      </View>
    </View>
    </View>
  );

  // Quiet Alma-style centered welcome canvas when the thread is empty (ZERO empty bordered boxes!)
  if (!hasMessages) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: compact ? 16 : 28,
          paddingBottom: 36,
        }}
      >
        <View style={{ width: "100%", maxWidth: 680, alignItems: "center", gap: 22 }}>
          <View style={{ alignItems: "center", gap: 8 }}>
            <View
              style={{
                width: 44,
                height: 44,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="Sparkles" size={19} color={theme.colors.accent} />
            </View>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 22,
                fontWeight: "600",
                letterSpacing: -0.3,
              }}
            >
              {botName}
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 13,
                textAlign: "center",
              }}
            >
              {t("emptyChatHint")}
            </Text>

            {/* Quiet inline host status line (no heavy borders) */}
            {hosts.length > 0 ? (
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  justifyContent: "center",
                  alignItems: "center",
                  gap: 12,
                  marginTop: 2,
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
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 11.5,
                        opacity: h.status === "online" ? 0.9 : 0.5,
                      }}
                    >
                      {h.label}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>

          {composer}

          {/* Subtle quick-starter chips directly below composer */}
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              justifyContent: "center",
              gap: 8,
            }}
          >
            {starters.map((item) => (
              <Pressable
                key={item.label}
                disabled={busy}
                onPress={() => onSend(item.prompt)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                  opacity: busy ? 0.5 : 1,
                })}
              >
                <Icon name={item.icon} size={12} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {item.label}
                </Text>
              </Pressable>
            ))}
          </View>

          {/* Compact active workers strip ONLY when workers actually exist */}
          {dispatchedWorkers.length > 0 ? (
            <View style={{ width: "100%", gap: 8, marginTop: 4 }}>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11.5,
                  fontWeight: "600",
                }}
              >
                {t("activeTasksPill")} ({dispatchedWorkers.length})
              </Text>
              <View style={{ gap: 6 }}>
                {dispatchedWorkers.slice(0, 4).map((w) => (
                  <Pressable
                    key={`${w.hostId}:${w.agentId}`}
                    onPress={() => onOpenWorker(w.hostId, w.agentId)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: 12,
                      paddingVertical: 9,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                      gap: 10,
                    })}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                      <View
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 999,
                          backgroundColor: resolveStatusColor(w.status, theme.colors),
                        }}
                      />
                      <Text
                        style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500", flex: 1 }}
                        numberOfLines={1}
                      >
                        {w.taskTitle}
                      </Text>
                    </View>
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

  // Full-height native-feel borderless chat canvas with pinned bottom composer
  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        ref={scrollRef as never}
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: compact ? 14 : 28,
          paddingTop: 18,
          paddingBottom: 24,
          alignItems: "center",
        }}
      >
        <View style={{ width: "100%", maxWidth: 740, gap: 14 }}>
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
                alignSelf: "flex-end",
                maxWidth: "82%",
                borderRadius: 16,
                borderBottomRightRadius: 4,
                backgroundColor: theme.colors.surface2,
                paddingHorizontal: 14,
                paddingVertical: 10,
                opacity: 0.85,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 14,
                  lineHeight: 21,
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
        }}
      >
        <View style={{ width: "100%", maxWidth: 740 }}>{composer}</View>
      </View>
    </View>
  );
}
