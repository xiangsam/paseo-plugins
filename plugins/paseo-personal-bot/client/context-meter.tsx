import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { createElement, memo } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { ThreadContextUsage } from "../shared/contracts";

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

export function formatTokenCount(tokens: number | null | undefined): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return "—";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 10 ? m.toFixed(0) : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(tokens));
}

export function formatCostUsd(cost: number | null | undefined): string | null {
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) return null;
  if (cost < 0.01) return `<$0.01`;
  if (cost < 10) return `$${cost.toFixed(2)}`;
  return `$${cost.toFixed(2)}`;
}

export interface LiveAgentUsageLike {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowMaxTokens?: number;
  contextWindowUsedTokens?: number;
}

/**
 * Merges real-time Paseo `agent.lastUsage` updates with the hub-provided
 * `BotChatThread.contextUsage` (which may come from either live daemon state or Pi session tail).
 */
export function mergeLiveContextUsage(
  live: LiveAgentUsageLike | null | undefined,
  fallback: ThreadContextUsage | null | undefined,
): ThreadContextUsage | null {
  const liveUsed =
    typeof live?.contextWindowUsedTokens === "number" &&
    Number.isFinite(live.contextWindowUsedTokens) &&
    live.contextWindowUsedTokens >= 0
      ? live.contextWindowUsedTokens
      : null;
  const liveMax =
    typeof live?.contextWindowMaxTokens === "number" &&
    Number.isFinite(live.contextWindowMaxTokens) &&
    live.contextWindowMaxTokens > 0
      ? live.contextWindowMaxTokens
      : null;

  if (liveUsed !== null) {
    const maxTokens = liveMax ?? fallback?.maxTokens ?? null;
    const percentage =
      maxTokens && maxTokens > 0
        ? Math.min(100, Math.max(0, Math.round((liveUsed / maxTokens) * 100)))
        : null;
    return {
      usedTokens: liveUsed,
      maxTokens,
      percentage,
      totalCostUsd:
        typeof live?.totalCostUsd === "number" && Number.isFinite(live.totalCostUsd)
          ? live.totalCostUsd
          : fallback?.totalCostUsd ?? null,
      inputTokens:
        typeof live?.inputTokens === "number" && Number.isFinite(live.inputTokens)
          ? live.inputTokens
          : fallback?.inputTokens ?? null,
      cachedInputTokens:
        typeof live?.cachedInputTokens === "number" && Number.isFinite(live.cachedInputTokens)
          ? live.cachedInputTokens
          : fallback?.cachedInputTokens ?? null,
      outputTokens:
        typeof live?.outputTokens === "number" && Number.isFinite(live.outputTokens)
          ? live.outputTokens
          : fallback?.outputTokens ?? null,
      source: "live",
    };
  }
  return fallback ?? null;
}

export function resolveContextColor(
  percentage: number | null | undefined,
  theme: PluginTheme,
): string {
  if (typeof percentage !== "number" || !Number.isFinite(percentage)) {
    return theme.colors.foregroundMuted;
  }
  if (percentage >= 85) return theme.colors.statusDanger;
  if (percentage >= 70) return theme.colors.statusWarning;
  return theme.colors.accent;
}

export function formatContextShortLabel(usage: ThreadContextUsage | null | undefined): string | null {
  if (!usage) return null;
  if (typeof usage.percentage === "number" && Number.isFinite(usage.percentage)) {
    return `${Math.round(usage.percentage)}%`;
  }
  if (typeof usage.usedTokens === "number" && Number.isFinite(usage.usedTokens) && usage.usedTokens > 0) {
    return formatTokenCount(usage.usedTokens);
  }
  return null;
}

export function formatContextSummaryLine(usage: ThreadContextUsage | null | undefined): string | null {
  if (!usage) return null;
  const used = usage.usedTokens;
  const max = usage.maxTokens;
  const pct = usage.percentage;
  if (
    typeof used === "number" &&
    Number.isFinite(used) &&
    typeof max === "number" &&
    Number.isFinite(max) &&
    max > 0
  ) {
    const pctNum = typeof pct === "number" ? Math.round(pct) : Math.min(100, Math.round((used / max) * 100));
    return `${formatTokenCount(used)} / ${formatTokenCount(max)} (${pctNum}%)`;
  }
  if (typeof used === "number" && Number.isFinite(used) && used > 0) {
    return `${formatTokenCount(used)} tokens`;
  }
  return null;
}

export const ContextRingIcon = memo(function ContextRingIcon({
  percentage,
  size = 15,
  strokeWidth = 2,
  theme,
}: {
  percentage: number | null | undefined;
  size?: number;
  strokeWidth?: number;
  theme: PluginTheme;
}) {
  const hasPct = typeof percentage === "number" && Number.isFinite(percentage);
  const clamped = hasPct ? Math.min(100, Math.max(0, percentage)) : 0;
  const color = hasPct
    ? clamped >= 85
      ? theme.colors.statusDanger
      : clamped >= 70
        ? theme.colors.statusWarning
        : theme.colors.accent
    : withColorAlpha(theme.colors.foregroundMuted, 0.45);
  const trackColor = withColorAlpha(theme.colors.foregroundMuted, 0.22);

  if (Platform.OS === "web") {
    const r = (size - strokeWidth) / 2;
    const cx = size / 2;
    const cy = size / 2;
    const circumference = 2 * Math.PI * r;
    const dashOffset = circumference * (1 - clamped / 100);
    return (
      <View
        style={{
          width: size,
          height: size,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        {createElement(
          "svg",
          {
            width: size,
            height: size,
            viewBox: `0 0 ${size} ${size}`,
            style: { display: "block", transform: "rotate(-90deg)" },
            "aria-hidden": true,
          },
          createElement("circle", {
            cx,
            cy,
            r,
            fill: "none",
            stroke: trackColor,
            strokeWidth,
          }),
          hasPct && clamped > 0
            ? createElement("circle", {
                cx,
                cy,
                r,
                fill: "none",
                stroke: color,
                strokeWidth,
                strokeLinecap: "round",
                strokeDasharray: `${circumference}`,
                strokeDashoffset: `${dashOffset}`,
              })
            : null,
        )}
      </View>
    );
  }

  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        borderWidth: strokeWidth,
        borderColor: hasPct ? color : trackColor,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    />
  );
});

export interface ThreadContextOverviewItem {
  agentId: string;
  title: string;
  isGeneral: boolean;
  isActive: boolean;
  isTarget: boolean;
  usage: ThreadContextUsage | null;
}

export const ContextUsagePopoverContent = memo(function ContextUsagePopoverContent({
  theme,
  t,
  targetItem,
  allItems,
  onSelectThread,
  onClose,
}: {
  theme: PluginTheme;
  t: TranslateFn;
  targetItem: ThreadContextOverviewItem | null;
  allItems: readonly ThreadContextOverviewItem[];
  onSelectThread?: (agentId: string) => void;
  onClose: () => void;
}) {
  const hairline = withColorAlpha(theme.colors.border, 0.45);
  const trackBg = withColorAlpha(theme.colors.foregroundMuted, 0.16);
  const targetUsage = targetItem?.usage ?? null;
  const targetPct =
    typeof targetUsage?.percentage === "number" ? Math.min(100, Math.max(0, targetUsage.percentage)) : null;
  const targetColor = resolveContextColor(targetPct, theme);
  const targetSummary = formatContextSummaryLine(targetUsage);
  const targetCost = formatCostUsd(targetUsage?.totalCostUsd);

  return (
    <View style={{ padding: 12, gap: 10 }}>
      {/* Current / target thread detail header */}
      <View style={{ gap: 6 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
            <Icon
              name={targetItem?.isGeneral ? "Inbox" : "Hash"}
              size={12.5}
              color={theme.colors.accent}
            />
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foreground,
                fontSize: 12.5,
                fontWeight: "600",
                flex: 1,
                minWidth: 0,
              }}
            >
              {targetItem?.title || t("contextUsageTitle" as never)}
            </Text>
          </View>
          {targetPct !== null ? (
            <Text
              style={{
                color: targetColor,
                fontSize: 12,
                fontWeight: "600",
                fontVariant: ["tabular-nums"],
              }}
            >
              {Math.round(targetPct)}%
            </Text>
          ) : null}
        </View>

        {targetPct !== null ? (
          <View
            style={{
              height: 5,
              borderRadius: 999,
              backgroundColor: trackBg,
              overflow: "hidden",
            }}
          >
            <View
              style={{
                height: "100%",
                width: `${Math.max(2, Math.round(targetPct))}%`,
                borderRadius: 999,
                backgroundColor: targetColor,
              }}
            />
          </View>
        ) : null}

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11.5,
              fontVariant: ["tabular-nums"],
            }}
          >
            {targetSummary ?? t("contextUsageNoData" as never)}
          </Text>
          {targetCost ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11,
                opacity: 0.78,
                fontVariant: ["tabular-nums"],
              }}
            >
              {targetCost}
            </Text>
          ) : null}
        </View>
      </View>

      {/* All threads breakdown (Inbox + all #project threads) */}
      {allItems.length > 1 ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: hairline,
            paddingTop: 8,
            gap: 5,
          }}
        >
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 10.5,
              fontWeight: "600",
              opacity: 0.75,
            }}
          >
            {t("contextUsageAllThreads" as never)}
          </Text>
          <ScrollView
            style={{ maxHeight: 200 }}
            contentContainerStyle={{ gap: 2 }}
            showsVerticalScrollIndicator={false}
          >
            {allItems.map((item) => {
              const pct =
                typeof item.usage?.percentage === "number"
                  ? Math.min(100, Math.max(0, item.usage.percentage))
                  : null;
              const barColor = resolveContextColor(pct, theme);
              const shortLabel = formatContextShortLabel(item.usage);
              const usedStr =
                typeof item.usage?.usedTokens === "number" && item.usage.usedTokens > 0
                  ? formatTokenCount(item.usage.usedTokens)
                  : null;
              const maxStr =
                typeof item.usage?.maxTokens === "number" && item.usage.maxTokens > 0
                  ? formatTokenCount(item.usage.maxTokens)
                  : null;
              const detailText = usedStr && maxStr ? `${usedStr}/${maxStr}` : usedStr;

              return (
                <Pressable
                  key={item.agentId}
                  onPress={() => {
                    if (onSelectThread) onSelectThread(item.agentId);
                    onClose();
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 7,
                    paddingHorizontal: 6,
                    paddingVertical: 5,
                    borderRadius: 7,
                    backgroundColor:
                      item.isTarget || item.isActive
                        ? withColorAlpha(theme.colors.foreground, 0.06)
                        : pressed
                          ? withColorAlpha(theme.colors.foreground, 0.04)
                          : "transparent",
                  })}
                >
                  <Icon
                    name={item.isGeneral ? "Inbox" : "Hash"}
                    size={11.5}
                    color={
                      item.isTarget || item.isActive
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      color:
                        item.isTarget || item.isActive
                          ? theme.colors.foreground
                          : theme.colors.foregroundMuted,
                      fontSize: 12,
                      fontWeight: item.isTarget || item.isActive ? "500" : "400",
                    }}
                  >
                    {item.title}
                  </Text>
                  {detailText ? (
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 10.5,
                        opacity: 0.65,
                        fontVariant: ["tabular-nums"],
                        flexShrink: 0,
                      }}
                    >
                      {detailText}
                    </Text>
                  ) : null}
                  <View
                    style={{
                      width: 34,
                      height: 4,
                      borderRadius: 999,
                      backgroundColor: trackBg,
                      overflow: "hidden",
                      flexShrink: 0,
                    }}
                  >
                    {pct !== null && pct > 0 ? (
                      <View
                        style={{
                          height: "100%",
                          width: `${Math.max(4, Math.round(pct))}%`,
                          borderRadius: 999,
                          backgroundColor: barColor,
                        }}
                      />
                    ) : null}
                  </View>
                  <Text
                    numberOfLines={1}
                    style={{
                      minWidth: 38,
                      textAlign: "right",
                      color:
                        pct !== null && pct >= 70
                          ? barColor
                          : theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: pct !== null && pct >= 70 ? "600" : "500",
                      opacity: shortLabel ? 0.92 : 0.4,
                      fontVariant: ["tabular-nums"],
                      flexShrink: 0,
                    }}
                  >
                    {shortLabel ?? "—"}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
});
