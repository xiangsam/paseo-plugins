import {
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useAgent,
  useAgents,
  useRpc,
  useTranslation,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  BOT_DISPATCHED_BY_LABEL,
  BOT_ROLE_COMMANDER,
  BOT_ROLE_LABEL,
  BOT_TASK_TITLE_LABEL,
  getHubStateRpc,
  getMemoryRpc,
  type HubWorkerItem,
  PERSONAL_BOT_HUB_SCREEN_ID,
  PERSONAL_BOT_STATUS_PANEL_ID,
} from "../shared/contracts";
import { resolveStatusColor } from "./dispatch-card";
import { messages } from "./translations";

function extractNeedsYourCallLines(projectsMarkdown: string): string[] {
  const lines = projectsMarkdown.split(/\r?\n/);
  let inSection = false;
  const items: string[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^##\s+/i.test(trimmed)) {
      if (inSection) break;
      if (/^##\s+needs\s+your\s+call\b/i.test(trimmed)) {
        inSection = true;
      }
      continue;
    }
    if (!inSection) continue;
    const bullet = raw.match(/^[-*]\s+(.+)$/);
    if (!bullet) continue;
    const cleaned = bullet[1]!
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .trim();
    if (!cleaned || /^\(none|无|暂无\)/i.test(cleaned)) continue;
    items.push(cleaned);
    if (items.length >= 3) break;
  }
  return items;
}

function PersonalBotPillSheet({
  theme,
  layout,
  workspaceId,
  agentId,
  close,
  openScreen,
}: PluginComposerPillPopoverProps) {
  const { t } = useTranslation(messages);
  const currentAgent = useAgent(agentId);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const getHubState = useRpc(getHubStateRpc);
  const getMemory = useRpc(getMemoryRpc);

  const [loading, setLoading] = useState(true);
  const [workers, setWorkers] = useState<HubWorkerItem[]>([]);
  const [needsCall, setNeedsCall] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void Promise.all([
      getHubState({}).catch(() => null),
      getMemory({ doc: "projects" }).catch(() => null),
    ]).then(([hub, proj]) => {
      if (!alive) return;
      const activeWorkers = (hub?.dispatchedWorkers ?? []).filter(
        (w) => w.status === "running" || w.status === "needs_input" || w.status === "failed",
      );
      setWorkers(activeWorkers);
      setNeedsCall(proj?.content ? extractNeedsYourCallLines(proj.content) : []);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [getHubState, getMemory]);

  const isDispatched = Boolean(currentAgent?.labels?.[BOT_DISPATCHED_BY_LABEL]);
  const taskTitle =
    currentAgent?.labels?.[BOT_TASK_TITLE_LABEL] || currentAgent?.title || "";

  const handleOpenBot = () => {
    close();
    openScreen({ screenId: PERSONAL_BOT_HUB_SCREEN_ID });
  };

  const handleOpenStatusPanel = () => {
    close();
    try {
      workspaceLayout.open(
        { panelId: PERSONAL_BOT_STATUS_PANEL_ID },
        { placement: layout.compact ? { type: "focused" } : { type: "explorer" } },
      );
    } catch {
      openScreen({ screenId: PERSONAL_BOT_HUB_SCREEN_ID });
    }
  };

  return (
    <View
      style={{
        width: layout.compact ? "100%" : 340,
        maxHeight: layout.compact ? 420 : 380,
        backgroundColor: theme.colors.surface0,
        padding: 14,
        gap: 12,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
          <Icon name="Sparkles" size={14} color={theme.colors.accent} />
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }}
          >
            {t("pillSheetTitle")}
          </Text>
        </View>
        <Pressable
          onPress={handleOpenBot}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 9,
            paddingVertical: 4,
            borderRadius: 999,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent,
          })}
        >
          <Text
            style={{
              color: theme.colors.accentForeground,
              fontSize: 11.5,
              fontWeight: "600",
            }}
          >
            {t("pillOpenBotAction")}
          </Text>
          <Icon name="ArrowUpRight" size={12} color={theme.colors.accentForeground} />
        </Pressable>
      </View>

      {isDispatched ? (
        <View
          style={{
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            paddingHorizontal: 10,
            paddingVertical: 8,
            gap: 2,
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
            {t("pillDispatchedHereBadge")}
          </Text>
          {taskTitle ? (
            <Text
              numberOfLines={2}
              style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500" }}
            >
              {taskTitle}
            </Text>
          ) : null}
        </View>
      ) : null}

      <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 10 }}>
        {loading ? (
          <View style={{ paddingVertical: 14, alignItems: "center" }}>
            <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
          </View>
        ) : (
          <>
            {workers.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {t("liveStripTitle")} · {workers.length}
                </Text>
                {workers.slice(0, 5).map((w) => (
                  <View
                    key={`${w.hostId}:${w.agentId}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      borderRadius: 9,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    }}
                  >
                    <View
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: 999,
                        backgroundColor: resolveStatusColor(w.status, theme.colors),
                        flexShrink: 0,
                      }}
                    />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text
                        numberOfLines={1}
                        style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}
                      >
                        {w.taskTitle}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                      >
                        {w.hostLabel} · {w.workspaceName}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            ) : null}

            {needsCall.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text
                  style={{
                    color: theme.colors.statusWarning,
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {t("pillNeedsCallHeading")} · {needsCall.length}
                </Text>
                {needsCall.map((line, idx) => (
                  <View
                    key={idx}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      borderRadius: 9,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    }}
                  >
                    <Text
                      numberOfLines={2}
                      style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 17 }}
                    >
                      {line}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {workers.length === 0 && needsCall.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("pillAllQuietHint")}
              </Text>
            ) : null}
          </>
        )}
      </ScrollView>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 8,
          paddingTop: 4,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        }}
      >
        <Pressable
          onPress={handleOpenStatusPanel}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
          })}
        >
          <Icon name="FolderKanban" size={12.5} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
            {t("pillOpenPanelAction")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * Quiet, context-aware Composer Pill (Paseo 0.20.2 `addComposerPillItem`):
 * Renders `null` (0px) in idle sessions so the composer stays clean; appears only when
 * this session was dispatched by Personal Bot or other workers are actively running /
 * waiting for approval across hosts.
 */
export function PersonalBotComposerPill({
  agentId,
  openPopover,
}: PluginComposerPillItemProps) {
  const { t } = useTranslation(messages);
  const currentAgent = useAgent(agentId);

  const attentionQuery = useMemo(
    () => ({
      where: (a: NonNullable<typeof currentAgent>) =>
        !a.background &&
        a.labels[BOT_ROLE_LABEL] !== BOT_ROLE_COMMANDER &&
        (a.attentionReason === "permission" || a.status === "error"),
    }),
    [],
  );
  const runningQuery = useMemo(
    () => ({
      where: (a: NonNullable<typeof currentAgent>) =>
        !a.background &&
        a.labels[BOT_ROLE_LABEL] !== BOT_ROLE_COMMANDER &&
        (a.status === "running" || a.status === "initializing"),
    }),
    [],
  );

  const attentionRefs = useAgents(attentionQuery);
  const runningRefs = useAgents(runningQuery);

  if (currentAgent?.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER) {
    return null;
  }

  const isDispatched = Boolean(currentAgent?.labels?.[BOT_DISPATCHED_BY_LABEL]);
  const otherAttention = attentionRefs.filter((ref) => ref.id !== agentId).length;
  const otherRunning = runningRefs.filter((ref) => ref.id !== agentId).length;

  if (!isDispatched && otherAttention === 0 && otherRunning === 0) {
    return null;
  }

  let label = t("pillDispatchedLabel");
  if (otherAttention > 0) {
    label = `Bot · ${otherAttention} ${t("statusNeedsInput")}`;
  } else if (otherRunning > 0) {
    label = `Bot · ${otherRunning} ${t("statusRunning")}`;
  }

  return (
    <ComposerPill
      icon="Sparkles"
      label={label}
      title={t("pillTitle")}
      onPress={() => openPopover(PersonalBotPillSheet)}
    />
  );
}
