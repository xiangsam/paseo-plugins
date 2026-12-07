import {
  getPaseoClient,
  type PluginScreenProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { messages } from "./translations";

type PluginTheme = PluginScreenProps["theme"];

export interface ThinkingChoice {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

export interface ModelChoice {
  provider: string;
  modelId: string;
  fullSpec: string;
  label: string;
  legacy: boolean;
  thinkingOptions: ThinkingChoice[];
  defaultThinkingOptionId?: string;
}

export function useHostModels(hostId: string) {
  const [loading, setLoading] = useState(true);
  const [choices, setChoices] = useState<ModelChoice[]>([]);
  const [providers, setProviders] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const api = getPaseoClient(hostId);
        const snap = await api.providers.snapshot();
        if (cancelled) return;
        const enabledEntries = (snap.entries ?? []).filter((e) => e.enabled !== false);
        const providerIds: string[] = [];
        const allChoices: ModelChoice[] = [];

        for (const entry of enabledEntries) {
          const models = (entry.models ?? []).filter((m) => m.isSelectable !== false);
          providerIds.push(entry.provider);
          if (models.length === 0) {
            allChoices.push({
              provider: entry.provider,
              modelId: "",
              fullSpec: entry.provider,
              label: entry.provider,
              legacy: false,
              thinkingOptions: [],
            });
            continue;
          }
          for (const m of models) {
            const thinkingOptions: ThinkingChoice[] = (m.thinkingOptions ?? []).map((opt) => ({
              id: opt.id,
              label: opt.label,
              description: opt.description,
              isDefault: opt.isDefault,
            }));
            allChoices.push({
              provider: entry.provider,
              modelId: m.id,
              fullSpec: `${entry.provider}/${m.id}`,
              label: m.label || m.id,
              legacy: Boolean(m.legacy),
              thinkingOptions,
              defaultThinkingOptionId: m.defaultThinkingOptionId,
            });
          }
        }
        allChoices.sort((a, b) => {
          if (a.legacy !== b.legacy) return a.legacy ? 1 : -1;
          return 0;
        });
        setProviders(providerIds);
        setChoices(allChoices);
      } catch {
        if (!cancelled) setChoices([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hostId]);

  return { loading, choices, providers };
}

export function formatShortModelLabel(provider?: string | null, model?: string | null): string {
  if (!provider && !model) return "Select model";
  if (!model) return provider ?? "Select model";
  const segments = model.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? model;
}

interface ModelPickerProps {
  theme: PluginTheme;
  hostId: string;
  loading: boolean;
  choices: ModelChoice[];
  providers: string[];
  currentSpec: string;
  allowClearLabel?: string;
  onClear?: () => void;
  onSelect: (choice: ModelChoice) => void;
  onClose: () => void;
}

export function ModelPickerPanel({
  theme,
  hostId,
  loading,
  choices,
  providers,
  currentSpec,
  allowClearLabel,
  onClear,
  onSelect,
  onClose,
}: ModelPickerProps) {
  const { t } = useTranslation(messages);
  const [query, setQuery] = useState("");
  const currentProvider = currentSpec.includes("/")
    ? currentSpec.slice(0, currentSpec.indexOf("/"))
    : currentSpec;
  const [selectedProvider, setSelectedProvider] = useState<string>(
    currentProvider && providers.includes(currentProvider) ? currentProvider : "all",
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return choices.filter((c) => {
      if (selectedProvider !== "all" && c.provider !== selectedProvider) return false;
      if (!q) return true;
      return (
        c.label.toLowerCase().includes(q) ||
        c.modelId.toLowerCase().includes(q) ||
        c.provider.toLowerCase().includes(q)
      );
    });
  }, [choices, query, selectedProvider]);

  const inputWebReset =
    Platform.OS === "web"
      ? ({ outlineStyle: "none", outlineWidth: 0, boxShadow: "none" } as Record<string, unknown>)
      : null;

  const popoverShadow =
    Platform.OS === "web"
      ? ({
          boxShadow: "0 14px 36px rgba(0, 0, 0, 0.34), 0 2px 8px rgba(0, 0, 0, 0.2)",
          backdropFilter: "blur(18px)",
        } as Record<string, unknown>)
      : null;

  return (
    <View
      style={[
        {
          alignSelf: "flex-start",
          width: "100%",
          maxWidth: 400,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          padding: 8,
          gap: 6,
        },
        popoverShadow,
      ]}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          paddingHorizontal: 6,
          paddingBottom: 4,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={t("searchModelPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          autoFocus
          style={[
            {
              flex: 1,
              color: theme.colors.foreground,
              fontSize: 12.5,
              paddingVertical: 3,
              borderWidth: 0,
              backgroundColor: "transparent",
            },
            inputWebReset,
          ]}
        />
        <Pressable onPress={onClose} style={{ padding: 3 }}>
          <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      {providers.length > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 3, paddingHorizontal: 2 }}>
          <Pressable
            onPress={() => setSelectedProvider("all")}
            style={{
              paddingHorizontal: 7,
              paddingVertical: 3,
              borderRadius: 6,
              backgroundColor:
                selectedProvider === "all" ? theme.colors.surface2 : "transparent",
            }}
          >
            <Text
              style={{
                color:
                  selectedProvider === "all"
                    ? theme.colors.foreground
                    : theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: selectedProvider === "all" ? "600" : "400",
              }}
            >
              {t("allProvidersLabel")}
            </Text>
          </Pressable>
          {providers.map((p) => {
            const active = selectedProvider === p;
            return (
              <Pressable
                key={p}
                onPress={() => setSelectedProvider(p)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 7,
                  paddingVertical: 3,
                  borderRadius: 6,
                  backgroundColor: active ? theme.colors.surface2 : "transparent",
                }}
              >
                {ProviderIcon ? <ProviderIcon provider={p} hostId={hostId} size={11} /> : null}
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: active ? "600" : "400",
                  }}
                >
                  {p}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <ScrollView style={{ maxHeight: 240 }} keyboardShouldPersistTaps="handled">
        <View style={{ gap: 1 }}>
          {allowClearLabel && onClear && !query.trim() ? (
            <Pressable
              onPress={onClear}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 8,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: !currentSpec || pressed ? theme.colors.surface2 : "transparent",
                gap: 8,
              })}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
                <Icon name="Sparkles" size={12.5} color={theme.colors.foregroundMuted} />
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: 12.5,
                    fontWeight: !currentSpec ? "600" : "400",
                  }}
                >
                  {allowClearLabel}
                </Text>
              </View>
              {!currentSpec ? <Icon name="Check" size={12} color={theme.colors.accent} /> : null}
            </Pressable>
          ) : null}
          {loading ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, padding: 8 }}>
              Loading...
            </Text>
          ) : filtered.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, padding: 8 }}>
              {t("noModelsFound")}
            </Text>
          ) : (
            filtered.slice(0, 80).map((choice) => {
              const active = choice.fullSpec === currentSpec;
              return (
                <Pressable
                  key={choice.fullSpec}
                  onPress={() => onSelect(choice)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    borderRadius: 8,
                    backgroundColor: active || pressed ? theme.colors.surface2 : "transparent",
                    gap: 8,
                  })}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                    {ProviderIcon ? <ProviderIcon provider={choice.provider} hostId={hostId} size={13} /> : null}
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 12.5,
                          fontWeight: active ? "600" : "400",
                        }}
                        numberOfLines={1}
                      >
                        {choice.label}
                      </Text>
                      {choice.modelId && choice.label !== choice.modelId ? (
                        <Text
                          style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}
                          numberOfLines={1}
                        >
                          {choice.modelId}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                  {active ? (
                    <Icon name="Check" size={12} color={theme.colors.accent} />
                  ) : null}
                </Pressable>
              );
            })
          )}
        </View>
      </ScrollView>
    </View>
  );
}

interface ThinkingPickerProps {
  theme: PluginTheme;
  options: ThinkingChoice[];
  currentId: string;
  onSelect: (option: ThinkingChoice) => void;
  onClose: () => void;
}

export function ThinkingPickerPanel({
  theme,
  options,
  currentId,
  onSelect,
  onClose,
}: ThinkingPickerProps) {
  const popoverShadow =
    Platform.OS === "web"
      ? ({
          boxShadow: "0 14px 36px rgba(0, 0, 0, 0.34), 0 2px 8px rgba(0, 0, 0, 0.2)",
          backdropFilter: "blur(18px)",
        } as Record<string, unknown>)
      : null;

  return (
    <View
      style={[
        {
          alignSelf: "flex-start",
          width: 220,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          padding: 6,
          gap: 2,
        },
        popoverShadow,
      ]}
    >
      {options.map((opt) => {
        const active = opt.id === currentId;
        return (
          <Pressable
            key={opt.id}
            onPress={() => {
              onSelect(opt);
              onClose();
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 9,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: active || pressed ? theme.colors.surface2 : "transparent",
              gap: 8,
            })}
          >
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12.5,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {opt.label}
              </Text>
              {opt.description ? (
                <Text
                  style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}
                  numberOfLines={1}
                >
                  {opt.description}
                </Text>
              ) : null}
            </View>
            {active ? <Icon name="Check" size={12} color={theme.colors.accent} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}
