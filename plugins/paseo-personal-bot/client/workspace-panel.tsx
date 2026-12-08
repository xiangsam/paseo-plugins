import {
  type PluginWorkspacePanelProps,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  getHubStateRpc,
  PERSONAL_BOT_HUB_SCREEN_ID,
} from "../shared/contracts";
import type { ParsedFileUrlTarget } from "../shared/markdown-parser";
import { formatStatusLabel, resolveStatusColor } from "./dispatch-card";
import { FilePreviewModal, type FilePreviewRequest } from "./file-preview-modal";
import type { MarkdownEntityIndex } from "./markdown";
import { MemoryTab } from "./memory-tab";
import { messages } from "./translations";
import { usePaseoTypography } from "./typography";

/**
 * Workspace Explorer / Pane panel (Paseo 0.20.2 `addWorkspacePanel`):
 * Surfaces live cross-host worker status + living PROJECTS.md / MEMORY.md directly
 * inside any workspace, dynamically updates its tab title via `tab.setTitle`, and
 * jumps straight into Personal Bot via `openScreen`.
 */
export function PersonalBotStatusPanel({
  theme,
  host,
  layout,
  navigation,
  tab,
  openScreen,
}: PluginWorkspacePanelProps) {
  const { t } = useTranslation(messages);
  const typography = usePaseoTypography(layout.compact);
  const getHubState = useRpc(getHubStateRpc);
  const { setTitle } = tab;

  const [hub, setHub] = useState<Awaited<ReturnType<typeof getHubState>> | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [filePreviewTarget, setFilePreviewTarget] = useState<FilePreviewRequest | null>(null);

  const loadHub = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = await getHubState({});
      setHub(next);
    } catch {
      // Keep previous snapshot
    } finally {
      setRefreshing(false);
    }
  }, [getHubState]);

  useEffect(() => {
    void loadHub();
    const timer = setInterval(() => {
      void loadHub();
    }, 15_000);
    return () => clearInterval(timer);
  }, [loadHub]);

  const activeWorkers = useMemo(
    () =>
      (hub?.dispatchedWorkers ?? []).filter(
        (w) => w.status === "running" || w.status === "needs_input" || w.status === "failed",
      ),
    [hub],
  );

  // Dynamically reflect live running/attention counts on the workspace tab title (0.20.2 tab.setTitle)
  useEffect(() => {
    if (typeof setTitle !== "function") return;
    const attention = activeWorkers.filter(
      (w) => w.status === "needs_input" || w.status === "failed",
    ).length;
    const running = activeWorkers.filter((w) => w.status === "running").length;
    if (attention > 0) {
      setTitle(`${t("panelTitleShort")} · ${attention} ${t("statusNeedsInput")}`);
    } else if (running > 0) {
      setTitle(`${t("panelTitleShort")} · ${running} ${t("statusRunning")}`);
    } else {
      setTitle(null);
    }
    return () => {
      setTitle(null);
    };
  }, [activeWorkers, setTitle, t]);

  const entityIndex = useMemo<MarkdownEntityIndex>(() => {
    const agentsByKey = new Map<
      string,
      { agentId: string; hostId: string; title?: string; hostLabel?: string }
    >();
    const workspacesById = new Map<string, { workspaceId: string; hostId: string; title?: string }>();
    if (hub) {
      for (const w of hub.dispatchedWorkers) {
        const entry = {
          agentId: w.agentId,
          hostId: w.hostId,
          title: w.taskTitle,
          hostLabel: w.hostLabel,
        };
        agentsByKey.set(w.agentId, entry);
        if (w.agentId.length >= 8) agentsByKey.set(w.agentId.slice(0, 8), entry);
      }
      for (const ws of hub.workspaces) {
        workspacesById.set(ws.id, { workspaceId: ws.id, hostId: ws.hostId, title: ws.title });
        for (const ag of ws.agents ?? []) {
          const entry = {
            agentId: ag.agentId,
            hostId: ws.hostId,
            title: ag.title,
            hostLabel: ws.hostLabel,
          };
          if (!agentsByKey.has(ag.agentId)) agentsByKey.set(ag.agentId, entry);
          if (ag.agentId.length >= 8 && !agentsByKey.has(ag.agentId.slice(0, 8))) {
            agentsByKey.set(ag.agentId.slice(0, 8), entry);
          }
        }
      }
    }
    return { agentsByKey, workspacesById };
  }, [hub]);

  const openAgent = useCallback(
    (hostId: string, agentId: string) => {
      navigation?.openAgent({ agentId, serverId: hostId || host.id });
    },
    [host.id, navigation],
  );

  const openWorkspace = useCallback(
    (hostId: string, workspaceId: string) => {
      navigation?.openWorkspace({ workspaceId, serverId: hostId || host.id });
    },
    [host.id, navigation],
  );

  const openFile = useCallback((target: ParsedFileUrlTarget) => {
    setFilePreviewTarget(target);
  }, []);

  const activeBotAgentId = hub?.bot?.agentId ?? null;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Slim panel header with Refresh + 0.20.2 openScreen jump to Personal Bot */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 14,
          paddingVertical: 9,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          <Icon name="Sparkles" size={14} color={theme.colors.accent} />
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}
          >
            {t("panelTitle")}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <Pressable
            onPress={() => void loadHub()}
            style={({ pressed }) => ({
              padding: 6,
              borderRadius: 8,
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
              opacity: refreshing ? 0.5 : 1,
            })}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
          <Pressable
            onPress={() => openScreen({ screenId: PERSONAL_BOT_HUB_SCREEN_ID })}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 9,
              paddingVertical: 5,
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
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: 14,
          gap: 14,
        }}
      >
        {/* Active cross-host workers strip */}
        {activeWorkers.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11.5,
                fontWeight: "600",
              }}
            >
              {t("liveStripTitle")} · {activeWorkers.length}
            </Text>
            {activeWorkers.map((w) => (
              <Pressable
                key={`${w.hostId}:${w.agentId}`}
                onPress={() => openAgent(w.hostId, w.agentId)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                })}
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
                <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500" }}
                  >
                    {w.taskTitle}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                  >
                    {w.hostLabel} · {w.workspaceName} · {formatStatusLabel(w.status, t)}
                  </Text>
                </View>
                <Icon name="ChevronRight" size={13} color={theme.colors.foregroundMuted} />
              </Pressable>
            ))}
          </View>
        ) : null}

        {/* Living PROJECTS.md / MEMORY.md panel */}
        <MemoryTab
          theme={theme}
          activeBotAgentId={activeBotAgentId}
          entityIndex={entityIndex}
          onOpenAgent={openAgent}
          onOpenWorkspace={openWorkspace}
          onOpenFile={openFile}
          onTidyStarted={() => {
            openScreen({ screenId: PERSONAL_BOT_HUB_SCREEN_ID });
          }}
        />
      </ScrollView>

      <FilePreviewModal
        target={filePreviewTarget}
        theme={theme}
        typography={typography}
        compact={layout.compact}
        onOpenFile={(next) => setFilePreviewTarget(next)}
        onClose={() => setFilePreviewTarget(null)}
      />
    </View>
  );
}
