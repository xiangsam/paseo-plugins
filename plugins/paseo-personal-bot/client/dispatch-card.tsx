import {
  type PluginTimelineItemProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { DispatchCardData, DispatchCardStatus } from "../shared/contracts";
import { stripMarkdownForPreview } from "../shared/markdown-parser";
import { PASEO_BUTTERFLY_ICON } from "./butterfly-icon";
import { useLiveWorkerStatus } from "./live-worker-status";
import { messages } from "./translations";
import { usePaseoTypography } from "./typography";

export function formatStatusLabel(
  status: DispatchCardStatus,
  t: ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"],
): string {
  switch (status) {
    case "running":
      return t("statusRunning");
    case "needs_input":
      return t("statusNeedsInput");
    case "completed":
      return t("statusCompleted");
    case "failed":
      return t("statusFailed");
    case "archived":
      return t("statusArchived");
    default:
      return t("statusIdle");
  }
}

export function resolveStatusColor(
  status: DispatchCardStatus,
  colors: PluginTimelineItemProps["theme"]["colors"],
): string {
  switch (status) {
    case "running":
      return colors.accent;
    case "needs_input":
      return colors.statusWarning;
    case "failed":
      return colors.statusDanger;
    case "completed":
      return colors.statusSuccess;
    default:
      return colors.foregroundMuted;
  }
}

export function DispatchCard({
  item,
  theme,
  host,
  layout,
}: PluginTimelineItemProps<DispatchCardData>) {
  const { t } = useTranslation(messages);
  const typography = usePaseoTypography(layout.compact, theme.fontSize);
  const data = item.data;
  const effectiveStatus = useLiveWorkerStatus(
    data.hostId || host.id,
    data.agentId,
    data.status,
  );
  const statusColor = resolveStatusColor(effectiveStatus, theme.colors);
  const statusText = formatStatusLabel(effectiveStatus, t);
  const cleanSummary = data.summary ? stripMarkdownForPreview(data.summary) : "";

  return (
    <View
      style={{
        width: "100%",
        overflow: "hidden",
        marginVertical: 6,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: 12,
        gap: 10,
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
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          <View style={{ flexShrink: 0 }}>
            <Icon icon={PASEO_BUTTERFLY_ICON} size={13.5} color={theme.colors.accent} />
          </View>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12,
              fontWeight: "500",
              flex: 1,
              minWidth: 0,
            }}
          >
            {t("cardHeader")}
          </Text>
        </View>
        <View style={{ flexShrink: 0 }}>
          <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
        </View>
      </View>

      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: typography.base,
          fontWeight: "600",
        }}
        numberOfLines={2}
      >
        {data.taskTitle}
      </Text>

      <View style={{ flexDirection: "row", gap: 8 }}>
        <View
          style={{
            flex: 1,
            minWidth: 0,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            paddingHorizontal: 10,
            paddingVertical: 8,
            gap: 3,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("workspaceLabel")}
          </Text>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 13,
              fontWeight: "500",
            }}
            numberOfLines={1}
          >
            {data.hostLabel ? `${data.hostLabel} · ${data.workspaceName}` : data.workspaceName}
          </Text>
        </View>

        <View
          style={{
            flex: 1,
            minWidth: 0,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            paddingHorizontal: 10,
            paddingVertical: 8,
            gap: 3,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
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
              style={{
                color: theme.colors.foreground,
                fontSize: 13,
                fontWeight: "500",
              }}
              numberOfLines={1}
            >
              {statusText}
            </Text>
          </View>
        </View>
      </View>

      {cleanSummary ? (
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: typography.sm,
            lineHeight: Math.round(typography.sm * 1.45),
          }}
          numberOfLines={3}
        >
          {cleanSummary}
        </Text>
      ) : null}
    </View>
  );
}
