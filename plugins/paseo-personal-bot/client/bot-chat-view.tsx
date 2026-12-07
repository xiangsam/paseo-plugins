import {
  type PluginScreenProps,
  useTranslation,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginScreenProps["theme"];
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  DispatchCardDataSchema,
  PERSONAL_BOT_CARD_KIND,
  type BotChatThread,
  type DispatchCardData,
} from "../shared/contracts";
import { formatStatusLabel, resolveStatusColor } from "./dispatch-card";
import { messages } from "./translations";
import type { BotChatEntry, BotChatState } from "./use-bot-chat";

interface BotChatViewProps {
  theme: PluginTheme;
  botHostId: string;
  threads: BotChatThread[];
  activeAgentId: string | null;
  chat: BotChatState;
  prompt: string;
  busy: boolean;
  onChangePrompt: (text: string) => void;
  onSend: () => void;
  onSelectThread: (agentId: string) => void;
  onNewThread: () => void;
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
          maxWidth: "85%",
          borderRadius: 14,
          borderBottomRightRadius: 4,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.border,
          paddingHorizontal: 13,
          paddingVertical: 9,
        }}
      >
        <Text
          selectable
          style={{
            color: theme.colors.foreground,
            fontSize: 13.5,
            lineHeight: 20,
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
        <Text
          selectable
          style={{
            color: theme.colors.foreground,
            fontSize: 13.5,
            lineHeight: 21,
          }}
        >
          {text}
        </Text>
      </View>
    );
  }

  if (item.type === "reasoning") {
    const text = "text" in item && typeof item.text === "string" ? item.text.trim() : "";
    if (!text) return null;
    const firstLine = text.split("\n").filter((l) => l.trim()).pop() ?? text;
    return (
      <View
        key={`r-${entry.seqStart}-${index}`}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          opacity: 0.72,
          paddingVertical: 1,
        }}
      >
        <Icon name="Sparkles" size={11} color={theme.colors.foregroundMuted} />
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            flex: 1,
          }}
        >
          {firstLine}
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
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 8,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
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
  botHostId,
  threads,
  activeAgentId,
  chat,
  prompt,
  busy,
  onChangePrompt,
  onSend,
  onSelectThread,
  onNewThread,
  onOpenWorker,
}: BotChatViewProps) {
  const { t } = useTranslation(messages);
  const [composerFocused, setComposerFocused] = useState(false);

  const isRunning =
    chat.agent?.status === "running" || chat.agent?.status === "initializing";
  const pendingPermissions = chat.agent?.pendingPermissions ?? [];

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

  return (
    <View style={{ gap: 12 }}>
      {/* In-page thread switcher bar (no extra tabs in Paseo's tab bar) */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", flex: 1 }}>
          {threads.slice(0, 5).map((thread, idx) => {
            const active = thread.agentId === activeAgentId;
            return (
              <Pressable
                key={thread.agentId}
                onPress={() => onSelectThread(thread.agentId)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                }}
              >
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 999,
                    backgroundColor:
                      thread.status === "running"
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted,
                  }}
                />
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11.5,
                    fontWeight: active ? "600" : "400",
                    maxWidth: 130,
                  }}
                  numberOfLines={1}
                >
                  {threads.length > 1 ? `#${idx + 1} ${thread.title}` : thread.title}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Pressable
          disabled={busy}
          onPress={onNewThread}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
            opacity: busy ? 0.5 : 1,
          })}
        >
          <Icon name="Plus" size={12} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground, fontSize: 11.5, fontWeight: "500" }}>
            {t("newChat")}
          </Text>
        </Pressable>
      </View>

      {/* Embedded Live Chat Stream */}
      <View
        style={{
          borderRadius: 14,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          padding: 14,
          minHeight: 220,
          gap: 10,
        }}
      >
        {chat.loading && chat.entries.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Loading...
          </Text>
        ) : chat.entries.length === 0 ? (
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 13,
              lineHeight: 20,
            }}
          >
            {t("emptyChatHint")}
          </Text>
        ) : (
          chat.entries.map((entry, idx) =>
            renderEntry(entry, idx, theme, botHostId, t, onOpenWorker),
          )
        )}

        {isRunning ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 2 }}>
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 999,
                backgroundColor: theme.colors.accent,
              }}
            />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("thinkingLabel")}
            </Text>
          </View>
        ) : null}

        {chat.error ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
            {chat.error}
          </Text>
        ) : null}

        {/* Inline permission approvals right inside the Personal Bot screen */}
        {pendingPermissions.map((perm) => (
          <View
            key={perm.id}
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.statusWarning,
              backgroundColor: theme.colors.surface2,
              padding: 10,
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
              {t("permissionRequired")}: {perm.title || perm.name}
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Pressable
                onPress={() => void chat.respondPermission(perm.id, true)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 5,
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
                  paddingHorizontal: 12,
                  paddingVertical: 5,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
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

      {/* Embedded Sculpted Composer Card (outer prism focus glow, zero inner rectangle) */}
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
          borderRadius: 14,
          borderWidth: 1,
          borderColor: composerFocused ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          padding: 14,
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
            ? ({
                dataSet: { composerInput: "1" },
              } as Record<string, unknown>)
            : {})}
          style={[
            {
              minHeight: 56,
              color: theme.colors.foreground,
              fontSize: 14,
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
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
            {chat.agent?.model
              ? `${chat.agent.provider}/${chat.agent.model}`
              : chat.agent?.provider ?? ""}
          </Text>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {isRunning ? (
              <Pressable
                onPress={() => void chat.stop()}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: theme.colors.statusDanger,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                })}
              >
                <Icon name="Square" size={11} color={theme.colors.statusDanger} />
                <Text
                  style={{
                    color: theme.colors.statusDanger,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  {t("stop")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              disabled={busy || prompt.trim().length === 0}
              onPress={onSend}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 7,
                borderRadius: 999,
                backgroundColor: theme.colors.accent,
                opacity: busy || prompt.trim().length === 0 ? 0.45 : pressed ? 0.85 : 1,
              })}
            >
              <Icon name="ArrowUp" size={13} color={theme.colors.accentForeground} />
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: 12.5,
                  fontWeight: "600",
                }}
              >
                {t("send")}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </View>
  );
}
