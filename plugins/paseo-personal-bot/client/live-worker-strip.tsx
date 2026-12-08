import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { HubWorkerItem } from "../shared/contracts";

type PluginTheme = PluginScreenProps["theme"];

export interface QueuedFollowUp {
  id: string;
  text: string;
  createdAt: number;
}

export interface AnsweredReceipt {
  id: string;
  title: string;
  summary: string;
  decision: "allow" | "deny";
  answeredAt: number;
}

function formatElapsedShort(iso?: string): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h${min % 60 > 0 ? `${min % 60}m` : ""}`;
}

/**
 * Compact collapsible live worker strip anchored above the composer.
 * Only renders when there are running or waiting-approval workers across any host.
 */
export const LiveWorkerStrip = memo(function LiveWorkerStrip({
  workers,
  theme,
  t,
  onOpenWorker,
}: {
  workers: readonly HubWorkerItem[];
  theme: PluginTheme;
  t: (key: string) => string;
  onOpenWorker: (hostId: string, agentId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  const activeWorkers = useMemo(
    () =>
      workers.filter(
        (w) => w.status === "running" || w.status === "needs_input",
      ),
    [workers],
  );

  if (activeWorkers.length === 0) return null;

  const runningCount = activeWorkers.filter((w) => w.status === "running").length;
  const waitingCount = activeWorkers.filter((w) => w.status === "needs_input").length;

  return (
    <View
      style={{
        marginBottom: 8,
        borderRadius: expanded ? 16 : 18,
        borderWidth: 1,
        borderColor: waitingCount > 0 ? theme.colors.statusWarning : theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
      }}
    >
      <Pressable
        onPress={() => setExpanded((e) => !e)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 11,
          paddingVertical: 7,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 999,
              backgroundColor:
                waitingCount > 0 ? theme.colors.statusWarning : theme.colors.statusSuccess,
            }}
          />
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
          >
            {t("liveStripTitle")}
          </Text>
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, flexShrink: 1 }}
          >
            {[
              runningCount > 0 ? `${runningCount} ${t("statusRunning")}` : "",
              waitingCount > 0 ? `${waitingCount} ${t("statusNeedsInput")}` : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        <Icon
          name={expanded ? "ChevronDown" : "ChevronUp"}
          size={13}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>

      {expanded ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingHorizontal: 8,
            paddingVertical: 6,
            gap: 4,
          }}
        >
          {activeWorkers.map((w) => {
            const dotColor =
              w.status === "needs_input"
                ? theme.colors.statusWarning
                : theme.colors.statusSuccess;
            const elapsed = formatElapsedShort(w.updatedAt);
            return (
              <Pressable
                key={`${w.hostId}:${w.agentId}`}
                onPress={() => onOpenWorker(w.hostId, w.agentId)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                  <View style={{ position: "relative", width: 18, height: 18, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                    {w.provider && ProviderIcon ? (
                      <ProviderIcon
                        provider={w.provider.split("/")[0] || w.provider}
                        hostId={w.hostId}
                        size={14}
                        color={theme.colors.foreground}
                      />
                    ) : (
                      <Icon name="Bot" size={14} color={theme.colors.foregroundMuted} />
                    )}
                    <View
                      style={{
                        position: "absolute",
                        right: -1,
                        bottom: -1,
                        width: 6.5,
                        height: 6.5,
                        borderRadius: 999,
                        backgroundColor: dotColor,
                        borderWidth: 1,
                        borderColor: theme.colors.surface1,
                      }}
                    />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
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
                      {w.hostLabel} · {w.workspaceName}
                      {elapsed ? ` · ${elapsed}` : ""}
                    </Text>
                  </View>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                  <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: "500" }}>
                    {t("openWorkerAction")}
                  </Text>
                  <Icon name="ArrowUpRight" size={12} color={theme.colors.accent} />
                </View>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

/**
 * Queued follow-up messages waiting for the current commander turn to finish.
 * Supports Edit, Steer (send immediately), Delete, and automatic Pause-on-error + Resume.
 */
export const QueuedMessagesStrip = memo(function QueuedMessagesStrip({
  items,
  pausedOnError,
  theme,
  t,
  onSteer,
  onEdit,
  onRemove,
  onResume,
}: {
  items: readonly QueuedFollowUp[];
  pausedOnError: boolean;
  theme: PluginTheme;
  t: (key: string) => string;
  onSteer: (id: string) => void;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
  onResume: () => void;
}) {
  if (items.length === 0) return null;

  return (
    <View
      style={{
        marginBottom: 8,
        borderRadius: 11,
        borderWidth: 1,
        borderColor: pausedOnError ? theme.colors.statusWarning : theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: 8,
        gap: 6,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 4,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon
            name={pausedOnError ? "AlertCircle" : "Clock"}
            size={12.5}
            color={pausedOnError ? theme.colors.statusWarning : theme.colors.accent}
          />
          <Text
            style={{
              color: pausedOnError ? theme.colors.statusWarning : theme.colors.foregroundMuted,
              fontSize: 11.5,
              fontWeight: "600",
            }}
          >
            {pausedOnError
              ? `${t("queuePausedLabel")} (${items.length})`
              : `${t("queueWaitingLabel")} (${items.length})`}
          </Text>
        </View>
        {pausedOnError ? (
          <Pressable
            onPress={onResume}
            style={({ pressed }) => ({
              paddingHorizontal: 8,
              paddingVertical: 3,
              borderRadius: 6,
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent,
            })}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: 11, fontWeight: "600" }}>
              {t("queueResumeAction")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {items.map((item) => (
        <View
          key={item.id}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 9,
            paddingVertical: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text
            numberOfLines={2}
            style={{ flex: 1, color: theme.colors.foreground, fontSize: 12.5, lineHeight: 17 }}
          >
            {item.text}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
            <Pressable
              onPress={() => onSteer(item.id)}
              style={({ pressed }) => ({
                paddingHorizontal: 7,
                paddingVertical: 3,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              })}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                {t("queueSteerAction")}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => onEdit(item.id)}
              style={({ pressed }) => ({
                padding: 4,
                borderRadius: 6,
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
              })}
            >
              <Icon name="Pencil" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
            <Pressable
              onPress={() => onRemove(item.id)}
              style={({ pressed }) => ({
                padding: 4,
                borderRadius: 6,
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
              })}
            >
              <Icon name="X" size={12.5} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
      ))}
    </View>
  );
});

/**
 * Quiet inline receipts for permissions and ask_user_question cards answered in this session.
 */
export const AnsweredReceiptsRow = memo(function AnsweredReceiptsRow({
  receipts,
  theme,
  t,
}: {
  receipts: readonly AnsweredReceipt[];
  theme: PluginTheme;
  t: (key: string) => string;
}) {
  const [expanded, setExpanded] = useState(false);
  if (receipts.length === 0) return null;

  const latest = receipts[receipts.length - 1]!;
  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
      }}
    >
      <Pressable
        onPress={() => setExpanded((e) => !e)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 11,
          paddingVertical: 7,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
          <Icon
            name={latest.decision === "allow" ? "CheckCircle2" : "XCircle"}
            size={13}
            color={
              latest.decision === "allow"
                ? theme.colors.statusSuccess
                : theme.colors.foregroundMuted
            }
          />
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 12, flex: 1 }}
          >
            {latest.decision === "allow" ? t("receiptAnsweredLabel") : t("receiptDeniedLabel")}
            {" · "}
            {latest.summary}
          </Text>
        </View>
        {receipts.length > 1 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {receipts.length} {expanded ? "▾" : "▸"}
          </Text>
        ) : null}
      </Pressable>

      {expanded && receipts.length > 1 ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingHorizontal: 11,
            paddingVertical: 7,
            gap: 5,
          }}
        >
          {receipts.map((r) => (
            <View key={r.id} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon
                name={r.decision === "allow" ? "Check" : "X"}
                size={11.5}
                color={
                  r.decision === "allow"
                    ? theme.colors.statusSuccess
                    : theme.colors.foregroundMuted
                }
              />
              <Text
                numberOfLines={2}
                style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, flex: 1 }}
              >
                {r.title}: {r.summary}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});
