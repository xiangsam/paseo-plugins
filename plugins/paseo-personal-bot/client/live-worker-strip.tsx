import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, Platform, Pressable, Text, View } from "react-native";
import type { HubWorkerItem } from "../shared/contracts";
import { ensureWebButterflyStyles } from "./web";

type PluginTheme = PluginScreenProps["theme"];

function parseHexRgb(color: string): [number, number, number] | null {
  const m = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const h = m[1]!;
  if (h.length === 3) {
    return [
      Number.parseInt(h[0]! + h[0]!, 16),
      Number.parseInt(h[1]! + h[1]!, 16),
      Number.parseInt(h[2]! + h[2]!, 16),
    ];
  }
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

function isDarkSurface(color: string): boolean {
  const rgb = parseHexRgb(color);
  if (!rgb) return true;
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 < 0.5;
}

function withAlpha(color: string, alpha: number): string {
  const rgb = parseHexRgb(color);
  if (!rgb) return color;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

function harnessTint(raw: string | undefined, dark: boolean, fallback: string): string {
  const lower = (raw ?? "").trim().toLowerCase().split("/")[0] ?? "";
  if (lower.includes("claude")) return dark ? "#DE7356" : "#C85A38";
  if (lower.includes("codex") || lower === "openai") return dark ? "#D8DEE9" : "#1F2937";
  if (lower === "pi" || lower.startsWith("pi-") || lower === "pi_agent") {
    return dark ? "#9B9EFF" : "#4F46E5";
  }
  if (lower.includes("opencode")) return dark ? "#7CC4FA" : "#2563EB";
  if (lower.includes("gemini")) return dark ? "#60A5FA" : "#2563EB";
  if (lower.includes("antigravity") || lower === "agy") return dark ? "#B096FF" : "#6D28D9";
  return fallback;
}

const StripOrbitSpinner = memo(function StripOrbitSpinner({
  color,
  size = 10.5,
}: {
  color: string;
  size?: number;
}) {
  const spin = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (Platform.OS === "web") return;
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 920,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [spin]);

  const ringStyle = {
    width: size,
    height: size,
    borderRadius: size / 2,
    borderWidth: 1.6,
    borderColor: withAlpha(color, 0.22),
    borderTopColor: color,
    borderRightColor: withAlpha(color, 0.62),
  };

  if (Platform.OS === "web") {
    return <View testID="pb-live-spinner" style={ringStyle} />;
  }

  return (
    <Animated.View
      style={[
        ringStyle,
        {
          transform: [
            {
              rotate: spin.interpolate({
                inputRange: [0, 1],
                outputRange: ["0deg", "360deg"],
              }),
            },
          ],
        },
      ]}
    />
  );
});

const StripRadarDot = memo(function StripRadarDot({
  color,
  size = 5.5,
}: {
  color: string;
  size?: number;
}) {
  const pulse = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (Platform.OS === "web") return;
    const loop = Animated.loop(
      Animated.timing(pulse, {
        toValue: 1,
        duration: 1850,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  const boxSize = size + 5;
  return (
    <View
      style={{
        width: boxSize,
        height: boxSize,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      {Platform.OS === "web" ? (
        <View
          testID="pb-live-radar-ring"
          style={{
            position: "absolute",
            width: size,
            height: size,
            borderRadius: 999,
            backgroundColor: withAlpha(color, 0.55),
          }}
        />
      ) : (
        <Animated.View
          style={{
            position: "absolute",
            width: size,
            height: size,
            borderRadius: 999,
            backgroundColor: withAlpha(color, 0.55),
            transform: [
              {
                scale: pulse.interpolate({
                  inputRange: [0, 0.8, 1],
                  outputRange: [0.95, 2.35, 2.35],
                }),
              },
            ],
            opacity: pulse.interpolate({
              inputRange: [0, 0.8, 1],
              outputRange: [0.7, 0, 0],
            }),
          }}
        />
      )}
      <View
        style={{
          width: size,
          height: size,
          borderRadius: 999,
          backgroundColor: color,
        }}
      />
    </View>
  );
});

import type { ComposerAttachmentsPayload } from "./composer-attachments";

export interface QueuedFollowUp {
  id: string;
  text: string;
  createdAt: number;
  targetAgentId?: string | null;
  targetThreadTitle?: string | null;
  attachments?: ComposerAttachmentsPayload;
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
  mode = "auto",
  expanded: controlledExpanded,
  onToggleExpanded,
}: {
  workers: readonly HubWorkerItem[];
  theme: PluginTheme;
  t: (key: string) => string;
  onOpenWorker: (hostId: string, agentId: string) => void;
  mode?: "auto" | "pill" | "panel";
  expanded?: boolean;
  onToggleExpanded?: () => void;
}) {
  const [internalExpanded, setInternalExpanded] = useState(false);
  const expanded = controlledExpanded ?? internalExpanded;
  const toggleExpanded = onToggleExpanded ?? (() => setInternalExpanded((e) => !e));
  const dark = isDarkSurface(theme.colors.surface0);

  useEffect(() => {
    ensureWebButterflyStyles();
  }, []);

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

  const glassStyle =
    Platform.OS === "web"
      ? ({
          backgroundImage: dark
            ? "linear-gradient(180deg, rgba(255, 255, 255, 0.045) 0%, transparent 62%)"
            : "linear-gradient(180deg, rgba(255, 255, 255, 0.65) 0%, transparent 62%)",
          backdropFilter: "blur(24px) saturate(170%)",
          WebkitBackdropFilter: "blur(24px) saturate(170%)",
          boxShadow: dark
            ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.12), 0 10px 28px -12px rgba(0, 0, 0, 0.56)"
            : "inset 0 0.5px 0 rgba(255, 255, 255, 0.92), 0 8px 22px -10px rgba(15, 23, 42, 0.12)",
        } as Record<string, unknown>)
      : null;

  const borderColor =
    waitingCount > 0
      ? withAlpha(theme.colors.statusWarning, 0.45)
      : dark
        ? "rgba(255, 255, 255, 0.09)"
        : "rgba(15, 23, 42, 0.085)";

  const renderWorkerRows = () => (
    <View style={{ paddingHorizontal: 8, paddingVertical: 6, gap: 4 }}>
      {activeWorkers.map((w) => {
        const isWaiting = w.status === "needs_input";
        const badgeColor = isWaiting ? theme.colors.statusWarning : theme.colors.accent;
        const elapsed = formatElapsedShort(w.updatedAt);
        const iconColor = harnessTint(w.provider, dark, theme.colors.foregroundMuted);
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
              backgroundColor: pressed
                ? dark
                  ? "rgba(255, 255, 255, 0.07)"
                  : "rgba(15, 23, 42, 0.05)"
                : "transparent",
            })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
              <View style={{ width: 18, height: 18, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                {w.provider && ProviderIcon ? (
                  <ProviderIcon
                    provider={w.provider.split("/")[0] || w.provider}
                    hostId={w.hostId}
                    size={14.5}
                    color={iconColor}
                  />
                ) : (
                  <Icon name="Bot" size={14} color={theme.colors.foregroundMuted} />
                )}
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
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4.5,
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 999,
                  backgroundColor: withAlpha(badgeColor, dark ? 0.14 : 0.1),
                }}
              >
                {isWaiting ? (
                  <StripRadarDot color={badgeColor} size={4.5} />
                ) : (
                  <StripOrbitSpinner color={badgeColor} size={10} />
                )}
                <Text
                  style={{
                    color: badgeColor,
                    fontSize: 10.5,
                    fontWeight: "500",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {isWaiting ? t("statusNeedsInput") : elapsed || t("statusRunning")}
                </Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: "500" }}>
                  {t("openWorkerAction")}
                </Text>
                <Icon name="ArrowUpRight" size={12} color={theme.colors.accent} />
              </View>
            </View>
          </Pressable>
        );
      })}
    </View>
  );

  if (mode === "panel") {
    if (!expanded) return null;
    return (
      <View
        style={[
          {
            width: "100%",
            marginBottom: 6,
            borderRadius: 16,
            borderWidth: 1,
            borderColor,
            backgroundColor: withAlpha(theme.colors.surface1, dark ? 0.62 : 0.80),
            overflow: "hidden",
          },
          glassStyle,
        ]}
      >
        {renderWorkerRows()}
      </View>
    );
  }

  if (mode === "pill") {
    return (
      <Pressable
        onPress={toggleExpanded}
        style={({ pressed }) => [
          {
            flexDirection: "row",
            alignItems: "center",
            gap: 6.5,
            minHeight: 28,
            paddingHorizontal: 11,
            paddingVertical: 4.5,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: expanded
              ? withAlpha(theme.colors.accent, 0.42)
              : borderColor,
            backgroundColor: pressed
              ? withAlpha(theme.colors.surface2, dark ? 0.58 : 0.86)
              : withAlpha(theme.colors.surface2, dark ? 0.44 : 0.78),
            maxWidth: "100%",
          },
          glassStyle,
        ]}
      >
        <StripRadarDot
          color={waitingCount > 0 ? theme.colors.statusWarning : theme.colors.accent}
          size={5.5}
        />
        <Text
          numberOfLines={1}
          style={{ color: theme.colors.foreground, fontSize: 11.5, fontWeight: "600" }}
        >
          {t("liveStripTitle")}
        </Text>
        <Text
          numberOfLines={1}
          style={{
            color: waitingCount > 0 ? theme.colors.statusWarning : theme.colors.accent,
            fontSize: 11.5,
            fontWeight: "500",
            flexShrink: 1,
          }}
        >
          {[
            runningCount > 0 ? `${runningCount} ${t("statusRunning")}` : "",
            waitingCount > 0 ? `${waitingCount} ${t("statusNeedsInput")}` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        <Icon
          name={expanded ? "ChevronDown" : "ChevronUp"}
          size={12.5}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>
    );
  }

  return (
    <View
      style={[
        {
          alignSelf: expanded ? "stretch" : "flex-start",
          width: expanded ? "100%" : undefined,
          maxWidth: "100%",
          marginBottom: 8,
          borderRadius: expanded ? 16 : 999,
          borderWidth: 1,
          borderColor,
          backgroundColor: withAlpha(theme.colors.surface2, dark ? 0.42 : 0.78),
          overflow: "hidden",
        },
        glassStyle,
      ]}
    >
      <Pressable
        onPress={toggleExpanded}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 11,
          paddingVertical: expanded ? 7 : 5.5,
          backgroundColor: pressed
            ? dark
              ? "rgba(255, 255, 255, 0.06)"
              : "rgba(15, 23, 42, 0.05)"
            : "transparent",
        })}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
            flex: expanded ? 1 : undefined,
            minWidth: 0,
            flexShrink: 1,
          }}
        >
          <StripRadarDot
            color={waitingCount > 0 ? theme.colors.statusWarning : theme.colors.accent}
            size={5.5}
          />
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
          >
            {t("liveStripTitle")}
          </Text>
          <Text
            numberOfLines={1}
            style={{
              color: waitingCount > 0 ? theme.colors.statusWarning : theme.colors.accent,
              fontSize: 11.5,
              fontWeight: "500",
              flexShrink: 1,
            }}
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
            borderTopColor: dark ? "rgba(255, 255, 255, 0.065)" : "rgba(15, 23, 42, 0.075)",
          }}
        >
          {renderWorkerRows()}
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
  const dark = isDarkSurface(theme.colors.surface0);

  return (
    <View
      style={[
        {
          marginBottom: 8,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: pausedOnError
            ? withAlpha(theme.colors.statusWarning, 0.48)
            : dark
              ? "rgba(255, 255, 255, 0.072)"
              : "rgba(15, 23, 42, 0.085)",
          backgroundColor: withAlpha(theme.colors.surface1, dark ? 0.58 : 0.76),
          padding: 8,
          gap: 6,
        },
        Platform.OS === "web"
          ? ({
              backgroundImage: dark
                ? "linear-gradient(180deg, rgba(255, 255, 255, 0.03) 0%, transparent 52%)"
                : "linear-gradient(180deg, rgba(255, 255, 255, 0.58) 0%, transparent 52%)",
              backdropFilter: "blur(22px) saturate(165%)",
              WebkitBackdropFilter: "blur(22px) saturate(165%)",
              boxShadow: dark
                ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.09), 0 8px 24px -12px rgba(0, 0, 0, 0.50)"
                : "inset 0 0.5px 0 rgba(255, 255, 255, 0.90), 0 6px 18px -10px rgba(15, 23, 42, 0.10)",
            } as Record<string, unknown>)
          : null,
      ]}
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
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
            {item.targetThreadTitle ? (
              <View
                style={{
                  paddingHorizontal: 5.5,
                  paddingVertical: 1.5,
                  borderRadius: 5,
                  backgroundColor: theme.colors.surface2,
                  flexShrink: 0,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 10.5, fontWeight: "500" }}>
                  # {item.targetThreadTitle}
                </Text>
              </View>
            ) : null}
            <Text
              numberOfLines={2}
              style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 12.5, lineHeight: 17 }}
            >
              {item.text}
            </Text>
          </View>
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
  onDismiss,
}: {
  receipts: readonly AnsweredReceipt[];
  theme: PluginTheme;
  t: (key: string) => string;
  onDismiss?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (receipts.length === 0) return null;

  const latest = receipts[receipts.length - 1]!;
  const expandable = receipts.length > 1;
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
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Pressable
          disabled={!expandable}
          onPress={expandable ? () => setExpanded((e) => !e) : undefined}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingLeft: 11,
            paddingRight: onDismiss ? 6 : 11,
            paddingVertical: 7,
            backgroundColor: expandable && pressed ? theme.colors.surface2 : "transparent",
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
          {expandable ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {receipts.length} {expanded ? "▾" : "▸"}
            </Text>
          ) : null}
        </Pressable>
        {onDismiss ? (
          <Pressable
            onPress={() => {
              setExpanded(false);
              onDismiss();
            }}
            hitSlop={6}
            style={({ pressed }) => ({
              padding: 4,
              marginRight: 6,
              borderRadius: 6,
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="X" size={12.5} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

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
