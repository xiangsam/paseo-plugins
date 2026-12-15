import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  normalizeProjectThreadKey,
  type BotChatThread,
  type HubProjectItem,
  type HubWorkerItem,
  type HubWorkspaceItem,
} from "../shared/contracts";
import {
  formatContextShortLabel,
  formatContextSummaryLine,
  resolveContextColor,
} from "./context-meter";

type PluginTheme = PluginScreenProps["theme"];
type TranslateFn = (key: never) => string;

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

function formatCompactAge(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

export interface ThreadMetrics {
  runningWorkers: number;
  needsInputWorkers: number;
  failedWorkers: number;
  hasUnread: boolean;
}

export function computeThreadMetrics(
  threads: readonly BotChatThread[],
  workers: readonly HubWorkerItem[],
  activeThreadId: string | null,
  lastReadAtByThread: Readonly<Record<string, number>>,
): Map<string, ThreadMetrics> {
  const byId = new Map<string, ThreadMetrics>();
  const idByProjectKey = new Map<string, string>();
  let generalId: string | null = null;

  for (const thread of threads) {
    // Empty threads with 0 real messages can NEVER show a false unread dot.
    const effectiveIso =
      thread.hasMessages === false
        ? null
        : thread.lastMessageAt || thread.updatedAt;
    const updatedMs = effectiveIso ? Date.parse(effectiveIso) : Number.NaN;
    const lastReadMs = lastReadAtByThread[thread.agentId] ?? 0;
    const hasUnread =
      thread.agentId !== activeThreadId &&
      thread.hasMessages !== false &&
      Number.isFinite(updatedMs) &&
      lastReadMs > 0 &&
      updatedMs > lastReadMs + 1_000;
    byId.set(thread.agentId, {
      runningWorkers: 0,
      needsInputWorkers: 0,
      failedWorkers: 0,
      hasUnread,
    });
    if (thread.threadKind === "general" && !generalId) {
      generalId = thread.agentId;
    }
    const pk = thread.projectKey || normalizeProjectThreadKey(thread.projectName);
    if (pk && !idByProjectKey.has(pk)) {
      idByProjectKey.set(pk, thread.agentId);
    }
  }

  for (const w of workers) {
    const pk = normalizeProjectThreadKey(w.projectName);
    const projectThreadId = pk ? idByProjectKey.get(pk) ?? null : null;
    const explicitNonGeneralId =
      w.botAgentId && w.botAgentId !== generalId && byId.has(w.botAgentId)
        ? w.botAgentId
        : null;
    const targetId = projectThreadId ?? explicitNonGeneralId ?? generalId;
    if (!targetId) continue;
    const m = byId.get(targetId);
    if (!m) continue;
    if (w.status === "running") m.runningWorkers += 1;
    else if (w.status === "needs_input") m.needsInputWorkers += 1;
    else if (w.status === "failed") m.failedWorkers += 1;
  }

  return byId;
}

function ThreadStatusGlyph({
  thread,
  metrics,
  isActive,
  theme,
}: {
  thread: BotChatThread;
  metrics: ThreadMetrics;
  isActive: boolean;
  theme: PluginTheme;
}) {
  if (metrics.needsInputWorkers > 0) {
    return (
      <View
        style={{
          width: 14,
          height: 14,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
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
      </View>
    );
  }

  if (metrics.failedWorkers > 0) {
    return (
      <View
        style={{
          width: 14,
          height: 14,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 999,
            backgroundColor: theme.colors.statusDanger,
          }}
        />
      </View>
    );
  }

  if (metrics.hasUnread && !isActive) {
    return (
      <View
        style={{
          width: 14,
          height: 14,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 999,
            backgroundColor: theme.colors.accent,
          }}
        />
      </View>
    );
  }

  const iconName =
    thread.threadKind === "general"
      ? "Inbox"
      : thread.threadKind === "project"
        ? "Hash"
        : "MessageSquare";

  return (
    <View
      style={{
        width: 14,
        height: 14,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        opacity: isActive ? 0.9 : 0.62,
      }}
    >
      <Icon
        name={iconName}
        size={12.5}
        color={isActive ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
    </View>
  );
}

export interface ThreadsPanelProps {
  theme: PluginTheme;
  t: TranslateFn;
  threads: readonly BotChatThread[];
  activeThreadId: string | null;
  workers: readonly HubWorkerItem[];
  workspaces: readonly HubWorkspaceItem[];
  projects: readonly HubProjectItem[];
  lastReadAtByThread: Readonly<Record<string, number>>;
  busy: boolean;
  onSelectThread: (agentId: string) => void;
  onCreateThread: (input: { title: string; projectName?: string }) => Promise<void>;
  onArchiveThread: (agentId: string) => Promise<void>;
  onCollapse?: () => void;
}

export const ThreadsCardContent = memo(function ThreadsCardContent({
  theme,
  t,
  threads,
  activeThreadId,
  workers,
  workspaces,
  projects,
  lastReadAtByThread,
  busy,
  onSelectThread,
  onCreateThread,
  onArchiveThread,
  onCollapse,
}: ThreadsPanelProps) {
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);

  useEffect(() => {
    if (!confirmArchiveId) return;
    const timer = setTimeout(() => setConfirmArchiveId(null), 3_500);
    return () => clearTimeout(timer);
  }, [confirmArchiveId]);

  const metricsMap = useMemo(
    () => computeThreadMetrics(threads, workers, activeThreadId, lastReadAtByThread),
    [activeThreadId, lastReadAtByThread, threads, workers],
  );

  const existingProjectKeys = useMemo(() => {
    const set = new Set<string>();
    for (const th of threads) {
      const pk = th.projectKey || normalizeProjectThreadKey(th.projectName);
      if (pk) set.add(pk);
    }
    return set;
  }, [threads]);

  // Rank suggested projects by live workspace recency so active projects (e.g. hot_graphv3,
  // anime_director) surface first instead of dormant local folders.
  const suggestedProjects = useMemo(() => {
    const activityByKey = new Map<string, { name: string; score: number }>();
    for (const ws of workspaces) {
      const name = ws.projectName?.trim();
      const key = normalizeProjectThreadKey(name);
      if (!name || !key || existingProjectKeys.has(key)) continue;
      const ts = ws.lastActivityAt ? Date.parse(ws.lastActivityAt) : 0;
      const boost = ws.runningCount > 0 ? 1e15 : ws.attentionCount > 0 ? 5e14 : 0;
      const score = boost + (Number.isFinite(ts) ? ts : 0);
      const prev = activityByKey.get(key);
      if (!prev || score > prev.score) {
        activityByKey.set(key, { name, score });
      }
    }
    for (const p of projects) {
      const name = p.displayName?.trim();
      const key = normalizeProjectThreadKey(name);
      if (!name || !key || existingProjectKeys.has(key) || activityByKey.has(key)) continue;
      activityByKey.set(key, { name, score: 0 });
    }
    const query = draftName.trim().toLowerCase();
    return [...activityByKey.values()]
      .filter((item) => !query || item.name.toLowerCase().includes(query))
      .sort((a, b) => b.score - a.score)
      .map((item) => item.name)
      .slice(0, 5);
  }, [draftName, existingProjectKeys, projects, workspaces]);

  const handleSubmitCreate = async () => {
    const name = draftName.trim();
    if (!name || busy) return;
    const normalizedInputKey = normalizeProjectThreadKey(name);
    const matchedProj =
      projects.find(
        (p) => normalizeProjectThreadKey(p.displayName) === normalizedInputKey,
      )?.displayName ??
      workspaces.find(
        (ws) => normalizeProjectThreadKey(ws.projectName) === normalizedInputKey,
      )?.projectName;
    // Treat any valid non-generic thread name as a first-class project thread immediately
    // (even before a workspace/repo exists on disk), so later worker dispatches for this
    // new project route cleanly into this exact thread without creating a duplicate!
    const effectiveProjectName = matchedProj || (normalizedInputKey ? name : undefined);
    setDraftName("");
    setCreating(false);
    await onCreateThread({
      title: effectiveProjectName || name,
      ...(effectiveProjectName ? { projectName: effectiveProjectName } : {}),
    });
  };

  const hairline = withColorAlpha(theme.colors.border, 0.42);
  const activeBg = withColorAlpha(theme.colors.foreground, 0.065);
  const hoverBg = withColorAlpha(theme.colors.foreground, 0.04);

  return (
    <View style={{ width: "100%", paddingVertical: 6 }}>
      {/* Quiet top caption row */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 12,
          paddingTop: 4,
          paddingBottom: 6,
        }}
      >
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 11,
            fontWeight: "500",
            opacity: 0.72,
          }}
        >
          {t("threadsPanelTitle" as never)}
        </Text>
        {onCollapse ? (
          <Pressable
            onPress={onCollapse}
            accessibilityLabel="Hide threads panel"
            style={({ pressed }) => ({
              width: 22,
              height: 22,
              borderRadius: 6,
              alignItems: "center",
              justifyContent: "center",
              opacity: pressed ? 0.95 : 0.55,
              backgroundColor: pressed ? hoverBg : "transparent",
            })}
          >
            <Icon name="PanelRightClose" size={12.5} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      {/* Thread rows */}
      <ScrollView
        style={{ maxHeight: 280 }}
        contentContainerStyle={{ paddingHorizontal: 6, gap: 1 }}
        showsVerticalScrollIndicator={false}
      >
        {threads.map((thread) => {
          const isActive = thread.agentId === activeThreadId;
          const isGeneral = thread.threadKind === "general";
          const metrics = metricsMap.get(thread.agentId) ?? {
            runningWorkers: 0,
            needsInputWorkers: 0,
            failedWorkers: 0,
            hasUnread: false,
          };
          const displayTitle = isGeneral
            ? t("threadGeneralLabel" as never)
            : thread.title || thread.projectName || "Thread";
          const confirming = confirmArchiveId === thread.agentId;
          const ctxUsage = thread.contextUsage ?? null;
          const ctxLabel = formatContextShortLabel(ctxUsage);
          const ctxPct = typeof ctxUsage?.percentage === "number" ? ctxUsage.percentage : null;
          const ctxSummary = formatContextSummaryLine(ctxUsage);
          const ctxToneColor =
            ctxPct !== null && ctxPct >= 70
              ? resolveContextColor(ctxPct, theme)
              : theme.colors.foregroundMuted;

          return (
            <View
              key={thread.agentId}
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderRadius: 7,
                backgroundColor: isActive ? activeBg : "transparent",
                height: 30,
                paddingLeft: 8,
                paddingRight: 7,
                gap: 7,
              }}
            >
              <Pressable
                onPress={() => onSelectThread(thread.agentId)}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: "100%",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <ThreadStatusGlyph
                  thread={thread}
                  metrics={metrics}
                  isActive={isActive}
                  theme={theme}
                />
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color:
                      isActive || metrics.hasUnread
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted,
                    fontSize: 12.5,
                    fontWeight: isActive || metrics.hasUnread ? "500" : "400",
                  }}
                >
                  {displayTitle}
                </Text>
                {ctxLabel && !(isActive && !isGeneral && confirming) ? (
                  <View
                    {...(Platform.OS === "web" && ctxSummary
                      ? ({ title: ctxSummary } as Record<string, unknown>)
                      : {})}
                    style={{
                      paddingHorizontal: 4,
                      paddingVertical: 1,
                      borderRadius: 4,
                      backgroundColor:
                        ctxPct !== null && ctxPct >= 70
                          ? withColorAlpha(ctxToneColor, 0.14)
                          : "transparent",
                      flexShrink: 0,
                    }}
                  >
                    <Text
                      style={{
                        color: ctxToneColor,
                        fontSize: 10.5,
                        fontWeight: ctxPct !== null && ctxPct >= 70 ? "600" : "400",
                        opacity: ctxPct !== null && ctxPct >= 70 ? 0.95 : 0.56,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {ctxLabel}
                    </Text>
                  </View>
                ) : null}
                {metrics.runningWorkers > 0 ? (
                  <Text
                    style={{
                      color: theme.colors.accent,
                      fontSize: 11,
                      fontWeight: "500",
                      opacity: 0.9,
                      flexShrink: 0,
                    }}
                  >
                    {metrics.runningWorkers}
                  </Text>
                ) : (!isActive || isGeneral) &&
                  (thread.hasMessages !== false &&
                    Boolean(thread.lastMessageAt || thread.updatedAt)) ? (
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                      opacity: 0.55,
                      flexShrink: 0,
                    }}
                  >
                    {formatCompactAge(thread.lastMessageAt || thread.updatedAt)}
                  </Text>
                ) : null}
              </Pressable>

              {isActive && !isGeneral ? (
                <Pressable
                  disabled={busy}
                  onPress={() => {
                    if (!confirming) {
                      setConfirmArchiveId(thread.agentId);
                      return;
                    }
                    setConfirmArchiveId(null);
                    void onArchiveThread(thread.agentId);
                  }}
                  accessibilityLabel="Archive thread"
                  style={({ pressed }) => ({
                    width: 20,
                    height: 20,
                    borderRadius: 5,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: confirming || pressed ? 1 : 0.55,
                    backgroundColor: confirming
                      ? withColorAlpha(theme.colors.statusWarning, 0.16)
                      : pressed
                        ? hoverBg
                        : "transparent",
                  })}
                >
                  <Icon
                    name={confirming ? "Check" : "Archive"}
                    size={11.5}
                    color={
                      confirming ? theme.colors.statusWarning : theme.colors.foregroundMuted
                    }
                  />
                </Pressable>
              ) : null}
            </View>
          );
        })}
      </ScrollView>

      {/* Hairline + calm "+ New thread" inline trigger (modeled after "+ Add project script") */}
      <View
        style={{
          marginTop: 6,
          paddingTop: 6,
          borderTopWidth: 1,
          borderTopColor: hairline,
          paddingHorizontal: 6,
        }}
      >
        {!creating ? (
          <Pressable
            disabled={busy}
            onPress={() => setCreating(true)}
            style={({ pressed }) => ({
              height: 29,
              borderRadius: 7,
              paddingHorizontal: 8,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              backgroundColor: pressed ? hoverBg : "transparent",
              opacity: busy ? 0.45 : 0.78,
            })}
          >
            <Icon name="Plus" size={12.5} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
              {t("threadNewAction" as never)}
            </Text>
          </Pressable>
        ) : (
          <View style={{ gap: 2 }}>
            {/* Single borderless input row (zero nested boxes, zero browser focus ring) */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                height: 30,
                paddingHorizontal: 8,
                borderBottomWidth: 1,
                borderBottomColor: withColorAlpha(theme.colors.accent, 0.55),
              }}
            >
              <Icon name="Hash" size={11.5} color={theme.colors.foregroundMuted} />
              <TextInput
                testID="pb-thread-input"
                value={draftName}
                onChangeText={setDraftName}
                placeholder={t("threadNewPlaceholder" as never)}
                placeholderTextColor={withColorAlpha(theme.colors.foregroundMuted, 0.65)}
                autoFocus
                returnKeyType="done"
                onSubmitEditing={() => void handleSubmitCreate()}
                style={[
                  {
                    flex: 1,
                    minWidth: 0,
                    color: theme.colors.foreground,
                    fontSize: 12.5,
                    paddingVertical: 0,
                    paddingHorizontal: 0,
                    borderWidth: 0,
                    backgroundColor: "transparent",
                  },
                  Platform.OS === "web"
                    ? ({
                        outlineStyle: "none",
                        outlineWidth: 0,
                        boxShadow: "none",
                      } as never)
                    : null,
                ]}
              />
              <Pressable
                onPress={() => {
                  setCreating(false);
                  setDraftName("");
                }}
                accessibilityLabel="Cancel new thread"
                style={({ pressed }) => ({
                  width: 20,
                  height: 20,
                  borderRadius: 5,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: pressed ? 0.95 : 0.55,
                })}
              >
                <Icon name="X" size={11.5} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>

            {/* Clean borderless project quick-pick rows (ranked by live activity) */}
            {suggestedProjects.length > 0 ? (
              <View style={{ paddingTop: 4, gap: 1 }}>
                {suggestedProjects.map((projName) => (
                  <Pressable
                    key={projName}
                    disabled={busy}
                    onPress={() => {
                      setCreating(false);
                      setDraftName("");
                      void onCreateThread({ title: projName, projectName: projName });
                    }}
                    style={({ pressed }) => ({
                      height: 28,
                      borderRadius: 7,
                      paddingHorizontal: 8,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      backgroundColor: pressed ? hoverBg : "transparent",
                    })}
                  >
                    <Icon
                      name="Hash"
                      size={11.5}
                      color={withColorAlpha(theme.colors.foregroundMuted, 0.58)}
                    />
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="tail"
                      style={{
                        flex: 1,
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                      }}
                    >
                      {projName}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
        )}
      </View>
    </View>
  );
});

export function ThreadsSheetModal({
  visible,
  onClose,
  ...rest
}: ThreadsPanelProps & { visible: boolean; onClose: () => void }) {
  return (
    <Modal
      open={visible}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={rest.t("threadsPanelTitle" as never)}
      icon={<Icon name="Hash" size={15} color={rest.theme.colors.accent} />}
    >
      <Modal.Content scrollable={false} style={{ padding: 0 }} contentContainerStyle={{ padding: 0 }}>
        <ThreadsCardContent
          {...rest}
          onSelectThread={(id) => {
            rest.onSelectThread(id);
            onClose();
          }}
        />
      </Modal.Content>
    </Modal>
  );
}
