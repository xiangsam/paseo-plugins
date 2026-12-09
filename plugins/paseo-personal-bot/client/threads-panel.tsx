import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import {
  normalizeProjectThreadKey,
  type BotChatThread,
  type HubProjectItem,
  type HubWorkerItem,
} from "../shared/contracts";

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
    const updatedMs = Date.parse(thread.updatedAt);
    const lastReadMs = lastReadAtByThread[thread.agentId] ?? 0;
    const hasUnread =
      thread.agentId !== activeThreadId &&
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
    const targetId =
      (w.botAgentId && byId.has(w.botAgentId) ? w.botAgentId : null) ??
      (pk ? idByProjectKey.get(pk) ?? null : null) ??
      generalId;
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
  const isBusy =
    thread.status === "running" ||
    thread.status === "initializing" ||
    metrics.runningWorkers > 0;

  if (isBusy) {
    return (
      <View style={{ width: 14, height: 14, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        {Platform.OS === "web" ? (
          <View
            testID="pb-live-spinner"
            style={{
              width: 11,
              height: 11,
              borderRadius: 999,
              borderWidth: 1.6,
              borderColor: withColorAlpha(theme.colors.accent, 0.22),
              borderTopColor: theme.colors.accent,
              borderRightColor: withColorAlpha(theme.colors.accent, 0.62),
            }}
          />
        ) : (
          <ActivityIndicator size="small" color={theme.colors.accent} />
        )}
      </View>
    );
  }

  if (metrics.needsInputWorkers > 0) {
    return (
      <View style={{ width: 14, height: 14, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <View
          style={{
            width: 6.5,
            height: 6.5,
            borderRadius: 999,
            backgroundColor: theme.colors.statusWarning,
          }}
        />
      </View>
    );
  }

  if (metrics.failedWorkers > 0) {
    return (
      <View style={{ width: 14, height: 14, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <View
          style={{
            width: 6.5,
            height: 6.5,
            borderRadius: 999,
            backgroundColor: theme.colors.statusDanger,
          }}
        />
      </View>
    );
  }

  if (metrics.hasUnread && !isActive) {
    return (
      <View style={{ width: 14, height: 14, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <View
          style={{
            width: 6.5,
            height: 6.5,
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
    <View style={{ width: 14, height: 14, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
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

  // Deduplicated known projects across all hosts that don't yet have a thread
  const suggestedProjects = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of projects) {
      const name = p.displayName?.trim();
      const key = normalizeProjectThreadKey(name);
      if (!name || !key || existingProjectKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(name);
    }
    return out.slice(0, 6);
  }, [existingProjectKeys, projects]);

  const totalRunningWorkers = useMemo(
    () => workers.filter((w) => w.status === "running").length,
    [workers],
  );
  const totalUnreadThreads = useMemo(() => {
    let count = 0;
    for (const m of metricsMap.values()) {
      if (m.hasUnread) count += 1;
    }
    return count;
  }, [metricsMap]);

  const handleSubmitCreate = async () => {
    const name = draftName.trim();
    if (!name || busy) return;
    const matchedProj = projects.find(
      (p) => normalizeProjectThreadKey(p.displayName) === normalizeProjectThreadKey(name),
    );
    setDraftName("");
    setCreating(false);
    await onCreateThread({
      title: matchedProj?.displayName || name,
      ...(matchedProj ? { projectName: matchedProj.displayName } : {}),
    });
  };

  const hairlineColor = withColorAlpha(theme.colors.border, 0.58);

  return (
    <View style={{ width: "100%" }}>
      {/* Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 12,
          paddingTop: 10,
          paddingBottom: 8,
          gap: 6,
        }}
      >
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 11.5,
            fontWeight: "600",
            letterSpacing: 0.2,
          }}
        >
          {t("threadsPanelTitle" as never)}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Pressable
            disabled={busy}
            onPress={() => setCreating((v) => !v)}
            accessibilityLabel="New thread"
            style={({ pressed }) => ({
              width: 24,
              height: 24,
              borderRadius: 6,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor:
                creating || pressed ? withColorAlpha(theme.colors.surface2, 0.85) : "transparent",
            })}
          >
            <Icon
              name={creating ? "X" : "Plus"}
              size={13}
              color={creating ? theme.colors.foreground : theme.colors.foregroundMuted}
            />
          </Pressable>
          {onCollapse ? (
            <Pressable
              onPress={onCollapse}
              accessibilityLabel="Hide threads panel"
              style={({ pressed }) => ({
                width: 24,
                height: 24,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed
                  ? withColorAlpha(theme.colors.surface2, 0.85)
                  : "transparent",
              })}
            >
              <Icon name="PanelRightClose" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Optional inline create bar */}
      {creating ? (
        <View
          style={{
            paddingHorizontal: 10,
            paddingBottom: 9,
            gap: 6,
            borderBottomWidth: 1,
            borderBottomColor: hairlineColor,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              paddingHorizontal: 8,
              paddingVertical: 4,
            }}
          >
            <TextInput
              value={draftName}
              onChangeText={setDraftName}
              placeholder={t("threadNewPlaceholder" as never)}
              placeholderTextColor={theme.colors.foregroundMuted}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={() => void handleSubmitCreate()}
              style={{
                flex: 1,
                minWidth: 0,
                color: theme.colors.foreground,
                fontSize: 12,
                paddingVertical: 2,
              }}
            />
            <Pressable
              disabled={!draftName.trim() || busy}
              onPress={() => void handleSubmitCreate()}
              style={({ pressed }) => ({
                paddingHorizontal: 7,
                paddingVertical: 3,
                borderRadius: 6,
                backgroundColor: draftName.trim()
                  ? pressed
                    ? withColorAlpha(theme.colors.accent, 0.8)
                    : theme.colors.accent
                  : theme.colors.surface2,
              })}
            >
              <Icon
                name="CornerDownLeft"
                size={11}
                color={
                  draftName.trim() ? theme.colors.accentForeground : theme.colors.foregroundMuted
                }
              />
            </Pressable>
          </View>
          {suggestedProjects.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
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
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 3,
                    paddingHorizontal: 7,
                    paddingVertical: 3,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: hairlineColor,
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                  })}
                >
                  <Icon name="Hash" size={10} color={theme.colors.foregroundMuted} />
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                  >
                    {projName}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
      ) : (
        <View style={{ height: 1, backgroundColor: hairlineColor }} />
      )}

      {/* Thread rows */}
      <ScrollView
        style={{ maxHeight: 300 }}
        contentContainerStyle={{ padding: 6, gap: 2 }}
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

          return (
            <View
              key={thread.agentId}
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderRadius: 8,
                backgroundColor: isActive
                  ? withColorAlpha(theme.colors.surface2, 0.92)
                  : "transparent",
                height: 31,
                paddingLeft: 8,
                paddingRight: 6,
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
                  gap: 7,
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
                    fontWeight: isActive || metrics.hasUnread ? "600" : "400",
                  }}
                >
                  {displayTitle}
                </Text>
                {metrics.runningWorkers > 0 ? (
                  <Text
                    style={{
                      color: theme.colors.accent,
                      fontSize: 11,
                      fontWeight: "600",
                      flexShrink: 0,
                    }}
                  >
                    {metrics.runningWorkers}
                  </Text>
                ) : !isActive || isGeneral ? (
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 10.5,
                      opacity: 0.72,
                      flexShrink: 0,
                    }}
                  >
                    {formatCompactAge(thread.updatedAt)}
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
                    backgroundColor: confirming
                      ? withColorAlpha(theme.colors.statusWarning, 0.2)
                      : pressed
                        ? theme.colors.surface0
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

      {/* Quiet footer summary (understated right-rail vibe) */}
      <View
        style={{
          borderTopWidth: 1,
          borderTopColor: hairlineColor,
          paddingHorizontal: 12,
          paddingVertical: 8,
          gap: 4,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("threadActiveWorkersLabel" as never)}
          </Text>
          <Text
            style={{
              color: totalRunningWorkers > 0 ? theme.colors.accent : theme.colors.foregroundMuted,
              fontSize: 11,
              fontWeight: totalRunningWorkers > 0 ? "600" : "400",
            }}
          >
            {totalRunningWorkers > 0 ? String(totalRunningWorkers) : t("threadAllQuietLabel" as never)}
          </Text>
        </View>
        {totalUnreadThreads > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("threadUnreadLabel" as never)}
            </Text>
            <Text
              style={{
                color: theme.colors.accent,
                fontSize: 11,
                fontWeight: "600",
              }}
            >
              {totalUnreadThreads}
            </Text>
          </View>
        ) : null}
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
