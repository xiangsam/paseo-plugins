import {
  type PluginScreenProps,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { getMemoryRpc, runRoutineNowRpc, saveMemoryRpc, undoMemoryRpc } from "../shared/contracts";
import { MarkdownView } from "./markdown";
import { messages } from "./translations";

type PluginTheme = PluginScreenProps["theme"];

const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
});

interface MemoryTabProps {
  theme: PluginTheme;
  activeBotAgentId?: string | null;
  onTidyStarted?: (agentId: string) => void;
}

export function MemoryTab({ theme, activeBotAgentId, onTidyStarted }: MemoryTabProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const fetchMemory = useRpc(getMemoryRpc);
  const saveMemory = useRpc(saveMemoryRpc);
  const undoMemory = useRpc(undoMemoryRpc);
  const runRoutineNow = useRpc(runRoutineNowRpc);
  const [tidying, setTidying] = useState(false);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState("");
  const [draft, setDraft] = useState("");
  const [filePath, setFilePath] = useState("~/.paseo/personal-bot/MEMORY.md");
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [undoCount, setUndoCount] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchMemory({});
      if (res.ok && res.content !== undefined) {
        setContent(res.content);
        setDraft(res.content);
        if (res.filePath) setFilePath(res.filePath);
        setUpdatedAt(res.updatedAt ?? null);
        setUndoCount(res.undoCount ?? 0);
      } else if (res.error) {
        toast.error(res.error);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [fetchMemory, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const res = await saveMemory({ content: draft });
      if (!res.ok || res.content === undefined) {
        toast.error(res.error ?? "Failed to save memory");
        return;
      }
      setContent(res.content);
      setDraft(res.content);
      setUpdatedAt(res.updatedAt ?? null);
      setUndoCount(res.undoCount ?? 0);
      setEditing(false);
      if (res.redactedSecrets && res.redactedSecrets > 0) {
        toast.show(t("memoryRedactedToast"), { variant: "warning" });
      } else {
        toast.show(t("memorySavedToast"), { variant: "success" });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }, [draft, saveMemory, t, toast]);

  const handleUndo = useCallback(async () => {
    setSaving(true);
    try {
      const res = await undoMemory({});
      if (!res.ok || res.content === undefined) {
        toast.error(res.error ?? "No previous snapshot");
        return;
      }
      setContent(res.content);
      setDraft(res.content);
      setUpdatedAt(res.updatedAt ?? null);
      setUndoCount(res.undoCount ?? 0);
      setEditing(false);
      toast.show(t("memoryUndoneToast"), { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }, [t, toast, undoMemory]);

  const handleTidyNow = useCallback(async () => {
    setTidying(true);
    try {
      const res = await runRoutineNow({
        id: "builtin-memory-upkeep",
        ...(activeBotAgentId ? { agentId: activeBotAgentId } : {}),
      });
      if (!res.ok) {
        toast.error(res.error ?? "Failed to start memory tidy");
        return;
      }
      toast.show(t("memoryTidyStartedToast"), { variant: "success" });
      if (res.agentId && onTidyStarted) {
        onTidyStarted(res.agentId);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setTidying(false);
    }
  }, [activeBotAgentId, onTidyStarted, runRoutineNow, t, toast]);

  const inputWebReset =
    Platform.OS === "web"
      ? ({ outlineStyle: "none", outlineWidth: 0, boxShadow: "none" } as Record<string, unknown>)
      : null;

  return (
    <View style={{ gap: 14 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>
            {t("memoryTitle")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("memorySubtitle")}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {editing ? (
            <>
              <Pressable
                disabled={saving}
                onPress={() => {
                  setDraft(content);
                  setEditing(false);
                }}
                style={({ pressed }) => ({
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {t("cancelAction")}
                </Text>
              </Pressable>
              <Pressable
                disabled={saving}
                onPress={() => void handleSave()}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: theme.colors.accent,
                  opacity: saving || pressed ? 0.8 : 1,
                })}
              >
                <Icon name="Check" size={13} color={theme.colors.accentForeground} />
                <Text
                  style={{
                    color: theme.colors.accentForeground,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  {t("memorySaveAction")}
                </Text>
              </Pressable>
            </>
          ) : (
            <>
              <Pressable
                disabled={loading || saving || tidying}
                onPress={() => void handleTidyNow()}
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
                  opacity: tidying ? 0.6 : 1,
                })}
              >
                <Icon name="Sparkles" size={12.5} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
                  {t("memoryTidyAction")}
                </Text>
              </Pressable>
              {undoCount > 0 ? (
                <Pressable
                  disabled={loading || saving}
                  onPress={() => void handleUndo()}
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
                  <Icon name="Undo2" size={12.5} color={theme.colors.foregroundMuted} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    {t("memoryUndoAction")} ({undoCount})
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                disabled={loading}
                onPress={() => void load()}
                style={({ pressed }) => ({
                  padding: 6,
                  borderRadius: 8,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
              </Pressable>
              <Pressable
                disabled={loading}
                onPress={() => {
                  setDraft(content);
                  setEditing(true);
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 11,
                  paddingVertical: 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                })}
              >
                <Icon name="Pencil" size={12.5} color={theme.colors.foreground} />
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
                  {t("memoryEditAction")}
                </Text>
              </Pressable>
            </>
          )}
        </View>
      </View>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <Text
          style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: MONO_FONT }}
          numberOfLines={1}
        >
          {filePath}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {content.length} chars{updatedAt ? ` · ${updatedAt.slice(0, 16).replace("T", " ")}` : ""}
        </Text>
      </View>

      <View
        style={{
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          padding: 14,
        }}
      >
        {loading ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>Loading...</Text>
        ) : editing ? (
          <TextInput
            value={draft}
            onChangeText={setDraft}
            multiline
            autoFocus
            style={[
              {
                minHeight: 320,
                color: theme.colors.foreground,
                fontFamily: MONO_FONT,
                fontSize: 12.5,
                lineHeight: 20,
                textAlignVertical: "top",
                borderWidth: 0,
                backgroundColor: "transparent",
                padding: 0,
              },
              inputWebReset,
            ]}
          />
        ) : (
          <MarkdownView text={content} theme={theme} />
        )}
      </View>
    </View>
  );
}
