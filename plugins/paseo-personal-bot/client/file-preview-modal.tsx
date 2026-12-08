import {
  type PluginScreenProps,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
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
  onOpenFile,
  onClose,
}: {
  target: FilePreviewRequest | null;
  theme: PluginTheme;
  typography: PaseoTypography;
  onOpenFile?: (next: FilePreviewRequest) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const readPreview = useRpc(readFilePreviewRpc);

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<PreviewPayload | null>(null);
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");

  const isMd = Boolean(target && isMarkdownFile(target.path));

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
        {/* Metadata & Action Bar */}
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

          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            {isMd && result?.ok && !result.isBinary ? (
              <Pressable
                onPress={() => setViewMode((m) => (m === "rendered" ? "raw" : "rendered"))}
                style={({ pressed }) => ({
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 8,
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
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 8,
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
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 8,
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
        </View>

        {/* Body */}
        <ScrollView
          style={{ flex: 1, minHeight: 280, maxHeight: 540 }}
          contentContainerStyle={{ padding: 14, gap: 8 }}
        >
          {loading ? (
            <View
              style={{
                paddingVertical: 40,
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
          ) : result && !result.ok ? (
            <View style={{ gap: 8, paddingVertical: 12 }}>
              <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
                {result.error || t("filePreviewFailed")}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                {t("filePreviewSshHint")}
              </Text>
            </View>
          ) : result?.isBinary ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, paddingVertical: 16 }}>
              {t("filePreviewBinary")}
            </Text>
          ) : result?.ok && isMd && viewMode === "rendered" ? (
            <MarkdownView
              text={result.content ?? ""}
              theme={theme}
              typography={typography}
              onOpenFile={onOpenFile}
            />
          ) : result?.ok ? (
            <View style={{ gap: 2 }}>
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
                      gap: 10,
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: 4,
                      backgroundColor: highlighted ? theme.colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        width: 36,
                        textAlign: "right",
                        color: highlighted ? theme.colors.accent : theme.colors.foregroundMuted,
                        opacity: highlighted ? 1 : 0.6,
                        fontFamily: typography.monoFontFamily,
                        fontSize: typography.code - 1,
                        lineHeight: typography.codeLineHeight,
                      }}
                    >
                      {lineNum}
                    </Text>
                    <Text
                      selectable
                      style={{
                        flex: 1,
                        color: theme.colors.foreground,
                        fontFamily: typography.monoFontFamily,
                        fontSize: typography.code,
                        lineHeight: typography.codeLineHeight,
                      }}
                    >
                      {line || " "}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}
        </ScrollView>
      </Modal.Content>
    </Modal>
  );
});
