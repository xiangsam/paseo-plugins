import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import {
  areQuestionsAnswered,
  buildQuestionSubmitResponse,
  isQuestionAnswered,
  isStructuredQuestionPermission,
  parseQuestionFormQuestions,
  resolveDismissLabel,
  shouldSubmitEmptyOnDismiss,
  type QuestionFormItem,
} from "../shared/question-form";
import type { BotPermissionResponse } from "./use-bot-chat";

function isDarkSurface(hex: string | undefined): boolean {
  if (!hex || !hex.startsWith("#")) return true;
  const raw = hex.slice(1);
  const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw.slice(0, 6);
  const n = Number.parseInt(full, 16);
  if (!Number.isFinite(n)) return true;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (r * 299 + g * 587 + b * 114) / 1000 < 140;
}

type PluginTheme = PluginScreenProps["theme"];

export interface PendingPermissionLike {
  id: string;
  name: string;
  kind?: string;
  title?: string;
  description?: string;
  input?: Record<string, unknown>;
  actions?: ReadonlyArray<{
    id: string;
    label: string;
    behavior: "allow" | "deny";
    variant?: "primary" | "secondary" | "danger";
  }>;
}

interface QuestionCardProps {
  perm: PendingPermissionLike;
  questions: readonly QuestionFormItem[];
  theme: PluginTheme;
  t: (key: string) => string;
  headerSlot?: ReactNode;
  onRespond: (
    requestId: string,
    response: BotPermissionResponse,
  ) => Promise<{ ok: boolean; error?: string }>;
}

const QuestionPermissionCard = memo(function QuestionPermissionCard({
  perm,
  questions,
  theme,
  t,
  headerSlot,
  onRespond,
}: QuestionCardProps) {
  const [selectedByIndex, setSelectedByIndex] = useState<Record<number, Set<number>>>({});
  const [otherTextByIndex, setOtherTextByIndex] = useState<Record<number, string>>({});
  const [activeIndex, setActiveIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const safeIndex = Math.min(activeIndex, Math.max(0, questions.length - 1));
  const currentQ = questions[safeIndex]!;
  const isLast = safeIndex === questions.length - 1;
  const currentAnswered = isQuestionAnswered(
    currentQ,
    safeIndex,
    selectedByIndex,
    otherTextByIndex,
  );
  const allAnswered = areQuestionsAnswered(questions, selectedByIndex, otherTextByIndex);
  const dismissLabel = resolveDismissLabel(questions, t("questionCancel"));

  const handleToggleOption = useCallback(
    (qIdx: number, optIdx: number, multiSelect: boolean) => {
      setErrorText(null);
      setSelectedByIndex((prev) => {
        const nextSet = new Set(prev[qIdx] ?? []);
        if (multiSelect) {
          if (nextSet.has(optIdx)) nextSet.delete(optIdx);
          else nextSet.add(optIdx);
        } else {
          if (nextSet.has(optIdx)) {
            nextSet.clear();
          } else {
            nextSet.clear();
            nextSet.add(optIdx);
          }
        }
        return { ...prev, [qIdx]: nextSet };
      });
      if (!multiSelect) {
        setOtherTextByIndex((prev) => {
          if (!prev[qIdx]) return prev;
          const next = { ...prev };
          delete next[qIdx];
          return next;
        });
      }
    },
    [],
  );

  const handleChangeOther = useCallback((qIdx: number, text: string, multiSelect: boolean) => {
    setErrorText(null);
    setOtherTextByIndex((prev) => ({ ...prev, [qIdx]: text }));
    if (!multiSelect && text.length > 0) {
      setSelectedByIndex((prev) => {
        if (!prev[qIdx] || prev[qIdx].size === 0) return prev;
        return { ...prev, [qIdx]: new Set() };
      });
    }
  }, []);

  const handleSubmit = useCallback(async () => {
    if (!allAnswered || submitting) return;
    setSubmitting(true);
    setErrorText(null);
    try {
      const payload = buildQuestionSubmitResponse(
        perm.input,
        questions,
        selectedByIndex,
        otherTextByIndex,
      );
      const res = await onRespond(perm.id, payload);
      if (!res.ok) {
        setErrorText(res.error ?? t("questionSubmitError"));
      }
    } finally {
      setSubmitting(false);
    }
  }, [allAnswered, onRespond, otherTextByIndex, perm.id, perm.input, questions, selectedByIndex, submitting, t]);

  const handleDismiss = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorText(null);
    try {
      const payload: BotPermissionResponse = shouldSubmitEmptyOnDismiss(questions)
        ? buildQuestionSubmitResponse(perm.input, questions, selectedByIndex, otherTextByIndex)
        : { behavior: "deny", message: "Dismissed by user" };
      const res = await onRespond(perm.id, payload);
      if (!res.ok) {
        setErrorText(res.error ?? t("questionSubmitError"));
      }
    } finally {
      setSubmitting(false);
    }
  }, [onRespond, otherTextByIndex, perm.id, perm.input, questions, selectedByIndex, submitting, t]);

  const currentSelected = selectedByIndex[safeIndex] ?? new Set<number>();
  const currentOther = otherTextByIndex[safeIndex] ?? "";
  const dark = isDarkSurface(theme.colors.surface0);

  return (
    <View
      style={[
        {
          borderRadius: 14,
          borderWidth: 1,
          borderColor: dark ? "rgba(255, 255, 255, 0.11)" : "rgba(15, 23, 42, 0.10)",
          backgroundColor:
            Platform.OS === "web"
              ? dark
                ? "rgba(26, 29, 41, 0.72)"
                : "rgba(255, 255, 255, 0.86)"
              : theme.colors.surface1,
          padding: 14,
          gap: 11,
        },
        Platform.OS === "web"
          ? ({
              backdropFilter: "blur(22px) saturate(160%)",
              WebkitBackdropFilter: "blur(22px) saturate(160%)",
              boxShadow: dark
                ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.10), 0 10px 28px -12px rgba(0, 0, 0, 0.45)"
                : "inset 0 0.5px 0 rgba(255, 255, 255, 0.90), 0 8px 22px -10px rgba(15, 23, 42, 0.10)",
            } as Record<string, unknown>)
          : null,
      ]}
    >
      {headerSlot ? (
        <View
          style={{
            paddingBottom: 9,
            borderBottomWidth: 1,
            borderBottomColor: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.07)",
          }}
        >
          {headerSlot}
        </View>
      ) : null}
      {/* Multi-question step selector pills */}
      {questions.length > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {questions.map((q, idx) => {
            const active = idx === safeIndex;
            const done = isQuestionAnswered(q, idx, selectedByIndex, otherTextByIndex);
            return (
              <Pressable
                key={`qtab-${idx}-${q.header}`}
                onPress={() => setActiveIndex(idx)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: active
                    ? theme.colors.accent
                    : done
                      ? theme.colors.statusSuccess
                      : theme.colors.border,
                  backgroundColor: active ? theme.colors.surface2 : "transparent",
                }}
              >
                {done ? (
                  <Icon name="Check" size={11} color={theme.colors.statusSuccess} />
                ) : null}
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11.5,
                    fontWeight: active ? "600" : "400",
                  }}
                  numberOfLines={1}
                >
                  {idx + 1}. {q.header}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Question header + prompt */}
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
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
              {currentQ.header}
            </Text>
          </View>
          {currentQ.multiSelect ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("questionMultiHint")}
            </Text>
          ) : null}
          {questions.length > 1 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              ({safeIndex + 1}/{questions.length})
            </Text>
          ) : null}
        </View>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 13.5,
            fontWeight: "600",
            lineHeight: 20,
          }}
        >
          {currentQ.question}
        </Text>
      </View>

      {/* Options list */}
      {currentQ.options.length > 0 ? (
        <View style={{ gap: 7 }}>
          {currentQ.options.map((opt, optIdx) => {
            const checked = currentSelected.has(optIdx);
            return (
              <Pressable
                key={`opt-${safeIndex}-${optIdx}`}
                disabled={submitting}
                onPress={() => handleToggleOption(safeIndex, optIdx, currentQ.multiSelect)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 10,
                  paddingHorizontal: 11,
                  paddingVertical: 9,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: checked ? theme.colors.accent : theme.colors.border,
                  backgroundColor: checked
                    ? theme.colors.surface2
                    : pressed
                      ? theme.colors.surface2
                      : theme.colors.surface0,
                  opacity: submitting ? 0.6 : 1,
                })}
              >
                <View
                  style={{
                    width: 16,
                    height: 16,
                    marginTop: 2,
                    borderRadius: currentQ.multiSelect ? 4 : 999,
                    borderWidth: 1.5,
                    borderColor: checked ? theme.colors.accent : theme.colors.foregroundMuted,
                    backgroundColor: checked ? theme.colors.accent : "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  {checked ? (
                    currentQ.multiSelect ? (
                      <Icon name="Check" size={10.5} color={theme.colors.accentForeground} />
                    ) : (
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 999,
                          backgroundColor: theme.colors.accentForeground,
                        }}
                      />
                    )
                  ) : null}
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 13,
                      fontWeight: checked ? "600" : "500",
                    }}
                  >
                    {opt.label}
                  </Text>
                  {opt.description ? (
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                        lineHeight: 17,
                      }}
                    >
                      {opt.description}
                    </Text>
                  ) : null}
                  {opt.preview ? (
                    <View
                      style={{
                        marginTop: 4,
                        padding: 8,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface1,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                      }}
                    >
                      <Text
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: 11.5,
                          fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
                        }}
                      >
                        {opt.preview}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Always-available optional custom answer row (matches pi / Paseo "Type something.") */}
      <TextInput
        value={currentOther}
        onChangeText={(txt) => handleChangeOther(safeIndex, txt, currentQ.multiSelect)}
        editable={!submitting}
        placeholder={currentQ.placeholder || t("questionCustomPlaceholder")}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{
          color: theme.colors.foreground,
          fontSize: 12.5,
          paddingHorizontal: 11,
          paddingVertical: 8,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: currentOther.trim() ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface0,
          ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as Record<string, unknown>) : {}),
        }}
      />

      {errorText ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText}</Text>
      ) : null}

      {/* Footer buttons */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          paddingTop: 2,
        }}
      >
        <Pressable
          disabled={submitting}
          onPress={() => void handleDismiss()}
          style={({ pressed }) => ({
            paddingHorizontal: 13,
            paddingVertical: 7,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            opacity: submitting ? 0.5 : 1,
          })}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {dismissLabel}
          </Text>
        </Pressable>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {!isLast ? (
            <Pressable
              disabled={submitting || !currentAnswered}
              onPress={() => setActiveIndex((i) => Math.min(i + 1, questions.length - 1))}
              style={({ pressed }) => ({
                paddingHorizontal: 14,
                paddingVertical: 7,
                borderRadius: 999,
                borderWidth: 1,
                borderColor:
                  allAnswered ? theme.colors.border : theme.colors.accent,
                backgroundColor: allAnswered
                  ? pressed
                    ? theme.colors.surface2
                    : theme.colors.surface0
                  : theme.colors.accent,
                opacity: submitting || !currentAnswered ? 0.45 : 1,
              })}
            >
              <Text
                style={{
                  color: allAnswered ? theme.colors.foreground : theme.colors.accentForeground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {t("questionNext")}
              </Text>
            </Pressable>
          ) : null}

          {isLast || allAnswered ? (
            <Pressable
              disabled={submitting || !allAnswered}
              onPress={() => void handleSubmit()}
              style={({ pressed }) => ({
                paddingHorizontal: 16,
                paddingVertical: 7,
                borderRadius: 999,
                backgroundColor: theme.colors.accent,
                opacity: submitting || !allAnswered ? 0.45 : pressed ? 0.85 : 1,
              })}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {t("questionSubmit")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );
});

export const PermissionRequestCard = memo(function PermissionRequestCard({
  perm,
  theme,
  t,
  headerSlot,
  onRespond,
}: {
  perm: PendingPermissionLike;
  theme: PluginTheme;
  t: (key: string) => string;
  headerSlot?: ReactNode;
  onRespond: (
    requestId: string,
    response: BotPermissionResponse,
  ) => Promise<{ ok: boolean; error?: string }>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const parsedQuestions = useMemo(
    () => (isStructuredQuestionPermission(perm) ? parseQuestionFormQuestions(perm.input) : null),
    [perm],
  );

  if (parsedQuestions) {
    return (
      <QuestionPermissionCard
        perm={perm}
        questions={parsedQuestions}
        theme={theme}
        t={t}
        headerSlot={headerSlot}
        onRespond={onRespond}
      />
    );
  }

  const runAction = async (response: BotPermissionResponse) => {
    if (submitting) return;
    setSubmitting(true);
    setErrorText(null);
    try {
      const res = await onRespond(perm.id, response);
      if (!res.ok) {
        setErrorText(res.error ?? t("questionSubmitError"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const dark = isDarkSurface(theme.colors.surface0);

  return (
    <View
      style={[
        {
          borderRadius: 14,
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
          backgroundColor:
            Platform.OS === "web"
              ? dark
                ? "rgba(26, 29, 41, 0.72)"
                : "rgba(255, 255, 255, 0.86)"
              : theme.colors.surface1,
          padding: 12,
          gap: 9,
        },
        Platform.OS === "web"
          ? ({
              backdropFilter: "blur(22px) saturate(160%)",
              WebkitBackdropFilter: "blur(22px) saturate(160%)",
              boxShadow: dark
                ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.10), 0 10px 28px -12px rgba(0, 0, 0, 0.45)"
                : "inset 0 0.5px 0 rgba(255, 255, 255, 0.90), 0 8px 22px -10px rgba(15, 23, 42, 0.10)",
            } as Record<string, unknown>)
          : null,
      ]}
    >
      {headerSlot ? (
        <View
          style={{
            paddingBottom: 8,
            borderBottomWidth: 1,
            borderBottomColor: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.07)",
          }}
        >
          {headerSlot}
        </View>
      ) : null}
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
        {t("permissionRequired")}: {perm.title || perm.name}
      </Text>
      {perm.description ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
          {perm.description}
        </Text>
      ) : null}
      {errorText ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText}</Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {perm.actions && perm.actions.length > 0 ? (
          perm.actions.map((action) => {
            const isPrimary = action.variant === "primary" || action.behavior === "allow";
            const isDanger = action.variant === "danger";
            return (
              <Pressable
                key={action.id}
                disabled={submitting}
                onPress={() =>
                  void runAction(
                    action.behavior === "allow"
                      ? { behavior: "allow", selectedActionId: action.id }
                      : {
                          behavior: "deny",
                          selectedActionId: action.id,
                          interrupt: false,
                          message: "Denied by user.",
                        },
                  )
                }
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 6,
                  borderRadius: 999,
                  borderWidth: isPrimary ? 0 : 1,
                  borderColor: isDanger ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: isPrimary
                    ? theme.colors.accent
                    : theme.colors.surface2,
                  opacity: submitting ? 0.55 : 1,
                }}
              >
                <Text
                  style={{
                    color: isPrimary
                      ? theme.colors.accentForeground
                      : isDanger
                        ? theme.colors.statusDanger
                        : theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: isPrimary ? "600" : "500",
                  }}
                >
                  {action.label}
                </Text>
              </Pressable>
            );
          })
        ) : (
          <>
            <Pressable
              disabled={submitting}
              onPress={() => void runAction({ behavior: "allow" })}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 6,
                borderRadius: 999,
                backgroundColor: theme.colors.accent,
                opacity: submitting ? 0.55 : 1,
              }}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {t("allow")}
              </Text>
            </Pressable>
            <Pressable
              disabled={submitting}
              onPress={() =>
                void runAction({
                  behavior: "deny",
                  interrupt: false,
                  message: "Denied by user.",
                })
              }
              style={{
                paddingHorizontal: 14,
                paddingVertical: 6,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                opacity: submitting ? 0.55 : 1,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("deny")}
              </Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
});
