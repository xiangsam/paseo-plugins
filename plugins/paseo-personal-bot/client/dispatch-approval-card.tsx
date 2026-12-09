import { type PluginScreenProps, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { PendingDispatchApproval } from "../shared/contracts";
import {
  formatShortModelLabel,
  type ModelChoice,
  ModelPickerPanel,
  useHostModels,
} from "./model-picker";
import { messages } from "./translations";

type PluginTheme = PluginScreenProps["theme"];

function splitSpec(spec: string): { provider: string; modelId: string } {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return { provider: trimmed, modelId: "" };
  return {
    provider: trimmed.slice(0, slash),
    modelId: trimmed.slice(slash + 1),
  };
}

function matchInitialChoice(
  choices: ModelChoice[],
  recommendedProvider: string,
): ModelChoice | null {
  if (choices.length === 0) return null;
  const trimmed = recommendedProvider.trim();
  if (trimmed) {
    const exact = choices.find((c) => c.fullSpec.toLowerCase() === trimmed.toLowerCase());
    if (exact) return exact;
    const { provider, modelId } = splitSpec(trimmed);
    if (provider && modelId) {
      const byModel = choices.find(
        (c) =>
          c.provider.toLowerCase() === provider.toLowerCase() &&
          c.modelId.toLowerCase() === modelId.toLowerCase(),
      );
      if (byModel) return byModel;
    }
    if (provider) {
      const byProvider = choices.find((c) => c.provider.toLowerCase() === provider.toLowerCase());
      if (byProvider) return byProvider;
    }
  }
  return choices[0] ?? null;
}

function pickThinkingForModel(
  model: ModelChoice | null,
  preferredId?: string,
): string {
  const opts = model?.thinkingOptions ?? [];
  if (opts.length === 0) return "";
  if (preferredId && opts.some((o) => o.id === preferredId)) {
    return preferredId;
  }
  if (
    model?.defaultThinkingOptionId &&
    opts.some((o) => o.id === model.defaultThinkingOptionId)
  ) {
    return model.defaultThinkingOptionId;
  }
  const markedDefault = opts.find((o) => o.isDefault);
  return markedDefault?.id ?? opts[0]?.id ?? "";
}

export interface DispatchApprovalCardProps {
  pending: PendingDispatchApproval;
  theme: PluginTheme;
  compact?: boolean;
  onResolve: (input: {
    id: string;
    approved: boolean;
    provider?: string;
    thinkingOptionId?: string;
    reason?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
}

export const DispatchApprovalCard = memo(function DispatchApprovalCard({
  pending,
  theme,
  compact = false,
  onResolve,
}: DispatchApprovalCardProps) {
  const { t } = useTranslation(messages);
  const { loading, choices, providers } = useHostModels(pending.hostId);

  const userTouchedRef = useRef(false);
  const lastModelByProviderRef = useRef<Record<string, string>>({});

  const initialSplit = splitSpec(pending.recommendedProvider);
  const [selectedProvider, setSelectedProvider] = useState<string>(initialSplit.provider);
  const [selectedSpec, setSelectedSpec] = useState<string>(pending.recommendedProvider);
  const [selectedThinkingId, setSelectedThinkingId] = useState<string>(
    pending.recommendedThinkingOptionId ?? "",
  );
  const [modelModalOpen, setModelModalOpen] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [submitting, setSubmitting] = useState<"approve" | "cancel" | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  // Sync recommended defaults once target host's live model catalog loads
  useEffect(() => {
    if (loading || choices.length === 0 || userTouchedRef.current) return;
    const matched = matchInitialChoice(choices, pending.recommendedProvider);
    if (!matched) return;
    setSelectedProvider(matched.provider);
    setSelectedSpec(matched.fullSpec);
    lastModelByProviderRef.current[matched.provider] = matched.fullSpec;
    setSelectedThinkingId(
      pickThinkingForModel(matched, pending.recommendedThinkingOptionId),
    );
  }, [choices, loading, pending.recommendedProvider, pending.recommendedThinkingOptionId]);

  const activeChoice = useMemo(
    () => choices.find((c) => c.fullSpec === selectedSpec) ?? null,
    [choices, selectedSpec],
  );

  const thinkingOptions = activeChoice?.thinkingOptions ?? [];

  const handleSelectHarness = (providerId: string) => {
    userTouchedRef.current = true;
    setSelectedProvider(providerId);
    const remembered = lastModelByProviderRef.current[providerId];
    const nextModel =
      (remembered ? choices.find((c) => c.fullSpec === remembered) : null) ??
      choices.find((c) => c.provider === providerId) ??
      null;
    if (nextModel) {
      setSelectedSpec(nextModel.fullSpec);
      lastModelByProviderRef.current[providerId] = nextModel.fullSpec;
      setSelectedThinkingId((prev) => pickThinkingForModel(nextModel, prev));
    } else {
      setSelectedSpec(providerId);
      setSelectedThinkingId("");
    }
  };

  const handleSelectModel = (choice: ModelChoice) => {
    userTouchedRef.current = true;
    setSelectedProvider(choice.provider);
    setSelectedSpec(choice.fullSpec);
    lastModelByProviderRef.current[choice.provider] = choice.fullSpec;
    setSelectedThinkingId((prev) => pickThinkingForModel(choice, prev));
    setModelModalOpen(false);
  };

  const handleSelectThinking = (optionId: string) => {
    userTouchedRef.current = true;
    setSelectedThinkingId(optionId);
  };

  const handleApprove = async () => {
    if (submitting) return;
    setSubmitting("approve");
    setErrorText(null);
    try {
      const res = await onResolve({
        id: pending.id,
        approved: true,
        provider: selectedSpec.trim() || pending.recommendedProvider || undefined,
        thinkingOptionId: selectedThinkingId.trim() || undefined,
      });
      if (!res.ok) {
        setErrorText(res.error ?? t("dispatchApproveError"));
      }
    } finally {
      setSubmitting(null);
    }
  };

  const handleCancel = async () => {
    if (submitting) return;
    setSubmitting("cancel");
    setErrorText(null);
    try {
      const res = await onResolve({
        id: pending.id,
        approved: false,
      });
      if (!res.ok) {
        setErrorText(res.error ?? t("dispatchApproveError"));
      }
    } finally {
      setSubmitting(null);
    }
  };

  const parsedSelected = splitSpec(selectedSpec);
  const displayProviderId = activeChoice?.provider || selectedProvider || parsedSelected.provider;
  const displayModelLabel =
    activeChoice?.label ||
    (parsedSelected.modelId
      ? formatShortModelLabel(parsedSelected.provider, parsedSelected.modelId)
      : loading
        ? t("loadingLabel")
        : t("dispatchAutoDefault"));

  const showWorktreeTag =
    !pending.workspaceId &&
    (pending.isolation === "worktree" ||
      (pending.isolation === "auto" && pending.riskLevel !== "low"));

  const locationText = [pending.hostLabel, pending.workspaceName || pending.project]
    .filter(Boolean)
    .join(" / ");

  return (
    <View
      style={{
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 12 : 14,
        gap: 10,
      }}
    >
      {/* Header row */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="SlidersHorizontal" size={13} color={theme.colors.accent} />
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 12.5,
              fontWeight: "600",
            }}
          >
            {t("dispatchConfirmTitle")}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          {locationText ? (
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                maxWidth: compact ? 180 : 280,
              }}
            >
              <Text
                numberOfLines={1}
                style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
              >
                {locationText}
              </Text>
            </View>
          ) : null}
          {showWorktreeTag ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
                {pending.branchName ? `worktree · ${pending.branchName}` : "worktree"}
              </Text>
            </View>
          ) : null}
        </View>
      </View>

      {/* Task title + collapsible prompt preview */}
      <View style={{ gap: 3 }}>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 13.5,
            fontWeight: "600",
            lineHeight: 19,
          }}
        >
          {pending.taskTitle}
        </Text>
        {pending.promptPreview ? (
          <Pressable onPress={() => setPromptExpanded((v) => !v)}>
            <Text
              numberOfLines={promptExpanded ? undefined : 2}
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                lineHeight: 17,
              }}
            >
              {pending.promptPreview}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Controls: Harness, Model, Thinking */}
      <View
        style={{
          gap: 8,
          paddingTop: 4,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        }}
      >
        {/* 1. Harness quick pills */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11.5,
              width: compact ? 54 : 62,
            }}
          >
            {t("dispatchHarnessLabel")}
          </Text>
          <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {loading && providers.length === 0 ? (
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            ) : providers.length > 0 ? (
              providers.map((p) => {
                const active = p.id === displayProviderId;
                return (
                  <Pressable
                    key={p.id}
                    disabled={Boolean(submitting)}
                    onPress={() => handleSelectHarness(p.id)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 9,
                      paddingVertical: 5,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active
                        ? theme.colors.surface2
                        : pressed
                          ? theme.colors.surface2
                          : "transparent",
                    })}
                  >
                    <ProviderIcon provider={p.id} size={13} />
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {p.label}
                    </Text>
                  </Pressable>
                );
              })
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {displayProviderId || t("dispatchAutoDefault")}
              </Text>
            )}
          </View>
        </View>

        {/* 2. Model picker trigger */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11.5,
              width: compact ? 54 : 62,
            }}
          >
            {t("dispatchModelLabel")}
          </Text>
          <Pressable
            disabled={Boolean(submitting) || (loading && choices.length === 0)}
            onPress={() => setModelModalOpen(true)}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
            })}
          >
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
              {displayProviderId ? <ProviderIcon provider={displayProviderId} size={13} /> : null}
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: theme.colors.foreground,
                  fontSize: 12.5,
                  fontWeight: "500",
                }}
              >
                {displayModelLabel}
              </Text>
            </View>
            <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        {/* 3. Thinking level quick pills (shown whenever the model exposes thinkingOptions) */}
        {thinkingOptions.length > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11.5,
                width: compact ? 54 : 62,
              }}
            >
              {t("dispatchThinkingLabel")}
            </Text>
            <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {thinkingOptions.map((opt) => {
                const active = opt.id === selectedThinkingId;
                return (
                  <Pressable
                    key={opt.id}
                    disabled={Boolean(submitting)}
                    onPress={() => handleSelectThinking(opt.id)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 9,
                      paddingVertical: 4,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active
                        ? theme.colors.surface2
                        : pressed
                          ? theme.colors.surface2
                          : "transparent",
                    })}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: 11.5,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
      </View>

      {errorText ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText}</Text>
      ) : null}

      {/* Footer actions */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 8,
          paddingTop: 2,
        }}
      >
        <Pressable
          disabled={Boolean(submitting)}
          onPress={handleCancel}
          style={({ pressed }) => ({
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            opacity: submitting ? 0.55 : 1,
          })}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5, fontWeight: "500" }}>
            {t("dispatchConfirmCancel")}
          </Text>
        </Pressable>
        <Pressable
          disabled={Boolean(submitting)}
          onPress={handleApprove}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 14,
            paddingVertical: 6,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
            opacity: submitting ? 0.72 : pressed ? 0.88 : 1,
          })}
        >
          {submitting === "approve" ? (
            <ActivityIndicator size="small" color={theme.colors.accentForeground} />
          ) : (
            <Icon name="Play" size={12} color={theme.colors.accentForeground} />
          )}
          <Text
            style={{
              color: theme.colors.accentForeground,
              fontSize: 12.5,
              fontWeight: "600",
            }}
          >
            {t("dispatchConfirmApprove")}
          </Text>
        </Pressable>
      </View>

      {/* Searchable model modal scoped to the target host */}
      <Modal
        open={modelModalOpen}
        onOpenChange={(open) => {
          if (!open) setModelModalOpen(false);
        }}
        title={t("dispatchModelPickerTitle")}
        icon={<Icon name="Sparkles" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content
          scrollable={false}
          style={{ flex: 1, padding: 0 }}
          contentContainerStyle={{ flex: 1, padding: 0, gap: 0 }}
        >
          <ModelPickerPanel
            theme={theme}
            hostId={pending.hostId}
            loading={loading}
            choices={choices}
            providers={providers}
            currentSpec={selectedSpec}
            compact={compact}
            variant="modal"
            onSelect={handleSelectModel}
            onClose={() => setModelModalOpen(false)}
          />
        </Modal.Content>
      </Modal>
    </View>
  );
});
