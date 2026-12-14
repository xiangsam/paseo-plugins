import {
  type PluginScreenProps,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Image, Platform, Pressable, Text, View } from "react-native";
import { readFilePreviewRpc } from "../shared/contracts";
import { MarkdownView } from "./markdown";
import { messages } from "./translations";
import type { PaseoTypography } from "./typography";

type PluginTheme = PluginScreenProps["theme"];

export interface FilePreviewRequest {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  hostId?: string;
  hostLabel?: string;
}

interface PreviewPayload {
  ok: boolean;
  path: string;
  fileName: string;
  source?: "local" | "ssh" | "none";
  hostLabel?: string;
  sshTarget?: string;
  content?: string;
  imageDataUrl?: string;
  truncated?: boolean;
  totalBytes?: number;
  isBinary?: boolean;
  error?: string;
}

function formatByteSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isMarkdownFile(filePath: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(filePath);
}

export const FilePreviewModal = memo(function FilePreviewModal({
  target,
  theme,
  typography,
  compact = false,
  onOpenFile,
  onQuoteToChat,
  onClose,
}: {
  target: FilePreviewRequest | null;
  theme: PluginTheme;
  typography: PaseoTypography;
  compact?: boolean;
  onOpenFile?: (next: FilePreviewRequest) => void;
  onQuoteToChat?: (snippet: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const readPreview = useRpc(readFilePreviewRpc);

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<PreviewPayload | null>(null);
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");
  const [wrapLines, setWrapLines] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const isMd = Boolean(target && isMarkdownFile(target.path));
  const useWideDesktopOverlay = Platform.OS === "web" && !compact;

  useEffect(() => {
    if (!target) {
      setResult(null);
      setLoading(false);
      return;
    }
    setViewMode(isMarkdownFile(target.path) ? "rendered" : "raw");
    let cancelled = false;
    setLoading(true);
    setResult(null);

    void readPreview({
      path: target.path,
      ...(target.hostId ? { hostId: target.hostId } : {}),
      ...(target.hostLabel ? { hostLabel: target.hostLabel } : {}),
    })
      .then((res) => {
        if (!cancelled) setResult(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setResult({
            ok: false,
            path: target.path,
            fileName: target.path.split("/").pop() || target.path,
            source: "none",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [readPreview, target]);

  // Esc closes the wide desktop preview overlay
  useEffect(() => {
    if (!target || !useWideDesktopOverlay) return;
    const win = globalThis as unknown as {
      addEventListener?: (t: string, fn: (e: { key?: string }) => void) => void;
      removeEventListener?: (t: string, fn: (e: { key?: string }) => void) => void;
    };
    const onKeyDown = (e: { key?: string }) => {
      if (e.key === "Escape") onClose();
    };
    win.addEventListener?.("keydown", onKeyDown);
    return () => {
      win.removeEventListener?.("keydown", onKeyDown);
    };
  }, [onClose, target, useWideDesktopOverlay]);

  const lines = useMemo(() => {
    if (!result?.content) return [];
    return result.content.replace(/\r\n/g, "\n").split("\n");
  }, [result?.content]);

  const title = result?.fileName || target?.path.split("/").pop() || t("filePreviewTitle");
  const lineRangeBadge =
    target?.lineStart !== undefined
      ? target.lineEnd && target.lineEnd !== target.lineStart
        ? `L${target.lineStart}–L${target.lineEnd}`
        : `L${target.lineStart}`
      : null;

  const lineDigits = Math.max(3, String(lines.length).length);
  const gutterWidth = Math.max(40, lineDigits * 9 + 12);
  const isCodeView = Boolean(result?.ok && !result.isBinary && !(isMd && viewMode === "rendered"));

  const renderCodeLines = () => {
    const codeRows = (
      <View style={{ minWidth: "100%", paddingVertical: 4 }}>
        {lines.map((line, i) => {
          const lineNum = i + 1;
          const highlighted =
            target?.lineStart !== undefined &&
            lineNum >= target.lineStart &&
            lineNum <= (target.lineEnd ?? target.lineStart);
          return (
            <View
              key={i}
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                paddingHorizontal: 8,
                paddingVertical: 1,
                borderRadius: 4,
                borderLeftWidth: highlighted ? 2 : 0,
                borderLeftColor: highlighted ? theme.colors.accent : "transparent",
                backgroundColor: highlighted ? theme.colors.surface2 : "transparent",
              }}
            >
              <Text
                style={{
                  width: gutterWidth,
                  textAlign: "right",
                  paddingRight: 12,
                  color: highlighted ? theme.colors.accent : theme.colors.foregroundMuted,
                  opacity: highlighted ? 1 : 0.52,
                  fontFamily: typography.monoFontFamily,
                  fontSize: typography.code - 1,
                  lineHeight: typography.codeLineHeight,
                  flexShrink: 0,
                  ...(Platform.OS === "web" ? ({ userSelect: "none" } as Record<string, unknown>) : {}),
                }}
              >
                {lineNum}
              </Text>
              <Text
                selectable
                style={{
                  flex: wrapLines ? 1 : undefined,
                  flexShrink: wrapLines ? 1 : 0,
                  color: theme.colors.foreground,
                  fontFamily: typography.monoFontFamily,
                  fontSize: typography.code,
                  lineHeight: typography.codeLineHeight,
                  ...(Platform.OS === "web"
                    ? ({ whiteSpace: wrapLines ? "pre-wrap" : "pre" } as Record<string, unknown>)
                    : {}),
                }}
              >
                {line || " "}
              </Text>
            </View>
          );
        })}
      </View>
    );

    if (!wrapLines) {
      return (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          contentContainerStyle={{ minWidth: "100%" }}
        >
          {codeRows}
        </ScrollView>
      );
    }
    return codeRows;
  };

  const renderActionButtons = (dense: boolean) => (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
      {isMd && result?.ok && !result.isBinary ? (
        <Pressable
          onPress={() => setViewMode((m) => (m === "rendered" ? "raw" : "rendered"))}
          style={({ pressed }) => ({
            paddingHorizontal: dense ? 9 : 10,
            paddingVertical: dense ? 4 : 5,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
          })}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            {viewMode === "rendered" ? t("filePreviewRaw") : t("filePreviewRendered")}
          </Text>
        </Pressable>
      ) : null}

      {isCodeView ? (
        <Pressable
          onPress={() => setWrapLines((w) => !w)}
          style={({ pressed }) => ({
            paddingHorizontal: dense ? 9 : 10,
            paddingVertical: dense ? 4 : 5,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: wrapLines ? theme.colors.accent : theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
          })}
        >
          <Text
            style={{
              color: wrapLines ? theme.colors.accent : theme.colors.foreground,
              fontSize: 12,
            }}
          >
            {wrapLines ? t("fileWrapLines") : t("fileNoWrapLines")}
          </Text>
        </Pressable>
      ) : null}

      {target && onQuoteToChat ? (
        <Pressable
          onPress={() => {
            let selected = "";
            if (Platform.OS === "web") {
              const win = globalThis as unknown as {
                getSelection?: () => { toString: () => string } | null;
              };
              selected = win.getSelection?.()?.toString().trim() ?? "";
            }
            const anchor =
              target.lineStart !== undefined
                ? target.lineEnd && target.lineEnd !== target.lineStart
                  ? `#L${target.lineStart}-L${target.lineEnd}`
                  : `#L${target.lineStart}`
                : "";
            const fileLink = `[${title}${anchor ? ` (${anchor.slice(1)})` : ""}](file://${target.path}${anchor})`;
            const snippet = selected
              ? `${fileLink}\n\`\`\`\n${selected.slice(0, 1600)}\n\`\`\`\n`
              : `${fileLink} `;
            onQuoteToChat(snippet);
            toast.show(t("fileQuotedToast"), { variant: "success" });
            onClose();
          }}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: dense ? 9 : 10,
            paddingVertical: dense ? 4 : 5,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
          })}
        >
          <Icon name="MessageSquarePlus" size={12} color={theme.colors.accent} />
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
            {t("fileQuoteToChat")}
          </Text>
        </Pressable>
      ) : null}

      {target ? (
        <Pressable
          onPress={() => {
            void copyText(target.path);
            toast.show(t("filePathCopiedToast"), { variant: "success" });
          }}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: dense ? 9 : 10,
            paddingVertical: dense ? 4 : 5,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
          })}
        >
          <Icon name="Copy" size={11.5} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            {t("fileCopyPath")}
          </Text>
        </Pressable>
      ) : null}

      {result?.ok && result.content ? (
        <Pressable
          onPress={() => {
            void copyText(result.content!);
            toast.show(t("fileContentCopiedToast"), { variant: "success" });
          }}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: dense ? 9 : 10,
            paddingVertical: dense ? 4 : 5,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
          })}
        >
          <Icon name="Copy" size={11.5} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            {t("fileCopyContent")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );

  const renderBodyContent = () => {
    if (loading) {
      return (
        <View
          style={{
            paddingVertical: 56,
            alignItems: "center",
            justifyContent: "center",
            gap: 10,
          }}
        >
          <ActivityIndicator size="small" color={theme.colors.accent} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
            {t("filePreviewLoading")}
          </Text>
        </View>
      );
    }
    if (result && !result.ok) {
      return (
        <View style={{ gap: 8, paddingVertical: 16 }}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
            {result.error || t("filePreviewFailed")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {t("filePreviewSshHint")}
          </Text>
        </View>
      );
    }
    if (result?.ok && result.imageDataUrl) {
      return (
        <View
          style={{
            alignItems: "center",
            justifyContent: "center",
            paddingVertical: 16,
            width: "100%",
          }}
        >
          <Image
            source={{ uri: result.imageDataUrl }}
            resizeMode="contain"
            style={{
              width: "100%",
              height: useWideDesktopOverlay ? 520 : 340,
              borderRadius: 10,
              backgroundColor: theme.colors.surface1,
            }}
          />
        </View>
      );
    }
    if (result?.isBinary) {
      return (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, paddingVertical: 16 }}>
          {t("filePreviewBinary")}
        </Text>
      );
    }
    if (result?.ok && isMd && viewMode === "rendered") {
      return (
        <View style={{ maxWidth: 880, width: "100%", alignSelf: "center" }}>
          <MarkdownView
            text={result.content ?? ""}
            theme={theme}
            typography={typography}
            onOpenFile={onOpenFile}
          />
        </View>
      );
    }
    if (result?.ok) {
      return renderCodeLines();
    }
    return null;
  };

  // Wide, comfortable desktop reader overlay (avoids Paseo Modal's narrow ~480px width cap)
  if (useWideDesktopOverlay) {
    if (!target) return null;
    return (
      <View
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          zIndex: 90,
          alignItems: "center",
          justifyContent: "center",
          padding: expanded ? 12 : 24,
        }}
      >
        {/* Dimmed backdrop — click outside to close */}
        <Pressable
          onPress={onClose}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            backgroundColor: "rgba(0, 0, 0, 0.56)",
            ...(Platform.OS === "web"
              ? ({ backdropFilter: "blur(6px)" } as Record<string, unknown>)
              : {}),
          }}
        />

        {/* Dialog card */}
        <View
          style={{
            width: expanded ? "98%" : "92%",
            maxWidth: expanded ? 1800 : 1180,
            height: expanded ? "96%" : "88%",
            borderRadius: 14,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            overflow: "hidden",
            ...(Platform.OS === "web"
              ? ({ boxShadow: "0 24px 64px rgba(0, 0, 0, 0.55)" } as Record<string, unknown>)
              : {}),
          }}
        >
          {/* Compact top header bar */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              paddingHorizontal: 16,
              paddingVertical: 11,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                flex: 1,
                minWidth: 0,
              }}
            >
              <Icon name="FileText" size={16} color={theme.colors.accent} />
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foreground,
                  fontSize: 14,
                  fontWeight: "600",
                  flexShrink: 1,
                }}
              >
                {title}
              </Text>
              {result?.hostLabel ? (
                <View
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 2,
                    borderRadius: 999,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    flexShrink: 0,
                  }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                    {result.hostLabel}
                    {result.sshTarget ? ` · ssh:${result.sshTarget}` : ""}
                  </Text>
                </View>
              ) : null}
              {result?.totalBytes !== undefined ? (
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 11.5,
                    flexShrink: 0,
                  }}
                >
                  {formatByteSize(result.totalBytes)}
                  {result.truncated ? ` (${t("filePreviewTruncated")})` : ""}
                </Text>
              ) : null}
              {lineRangeBadge ? (
                <Text
                  style={{
                    color: theme.colors.accent,
                    fontSize: 11.5,
                    fontWeight: "600",
                    flexShrink: 0,
                  }}
                >
                  {lineRangeBadge}
                </Text>
              ) : null}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {renderActionButtons(true)}
              <Pressable
                onPress={() => setExpanded((e) => !e)}
                accessibilityLabel={expanded ? t("fileRestorePreview") : t("fileExpandPreview")}
                style={({ pressed }) => ({
                  padding: 6,
                  borderRadius: 7,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Icon
                  name={expanded ? "Minimize2" : "Maximize2"}
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>
              <Pressable
                onPress={onClose}
                accessibilityLabel="Close"
                style={({ pressed }) => ({
                  padding: 6,
                  borderRadius: 7,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
          </View>

          {/* Subtle full-path strip */}
          <View
            style={{
              paddingHorizontal: 16,
              paddingVertical: 6,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <Text
              selectable
              numberOfLines={1}
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11.5,
                fontFamily: typography.monoFontFamily,
              }}
            >
              {target.path}
            </Text>
          </View>

          {/* Full-height scrollable body */}
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{
              paddingHorizontal: isCodeView ? 12 : 24,
              paddingVertical: isCodeView ? 12 : 20,
              gap: 8,
            }}
          >
            {renderBodyContent()}
          </ScrollView>
        </View>
      </View>
    );
  }

  // Native mobile / compact fallback using Paseo's native sheet Modal
  return (
    <Modal
      title={title}
      icon={<Icon name="FileText" size={16} color={theme.colors.accent} />}
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content
        scrollable={false}
        style={{ flex: 1, padding: 0 }}
        contentContainerStyle={{ flex: 1, padding: 0, gap: 0 }}
      >
        <View
          style={{
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            {result?.hostLabel ? (
              <View
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 2,
                  borderRadius: 999,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                  {result.hostLabel}
                  {result.sshTarget ? ` · ssh:${result.sshTarget}` : ""}
                </Text>
              </View>
            ) : null}
            {result?.totalBytes !== undefined ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                {formatByteSize(result.totalBytes)}
                {result.truncated ? ` (${t("filePreviewTruncated")})` : ""}
              </Text>
            ) : null}
            {lineRangeBadge ? (
              <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: "600" }}>
                {lineRangeBadge}
              </Text>
            ) : null}
          </View>

          {target ? (
            <Text
              selectable
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11.5,
                fontFamily: typography.monoFontFamily,
              }}
              numberOfLines={2}
            >
              {target.path}
            </Text>
          ) : null}

          {renderActionButtons(false)}
        </View>

        <ScrollView
          style={{ flex: 1, minHeight: 280 }}
          contentContainerStyle={{ padding: 14, gap: 8 }}
        >
          {renderBodyContent()}
        </ScrollView>
      </Modal.Content>
    </Modal>
  );
});
