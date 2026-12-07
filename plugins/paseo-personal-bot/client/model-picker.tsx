import {
  getPaseoClient,
  type PluginScreenProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { messages } from "./translations";

type PluginTheme = PluginScreenProps["theme"];

export interface ModelChoice {
  provider: string;
  modelId: string;
  fullSpec: string;
  label: string;
  legacy: boolean;
}

interface ModelPickerProps {
  theme: PluginTheme;
  hostId: string;
  currentSpec: string;
  onSelect: (choice: ModelChoice) => void;
  onClose: () => void;
}

export function formatShortModelLabel(provider?: string | null, model?: string | null): string {
  if (!provider && !model) return "Select model";
  if (!model) return provider ?? "Select model";
  const segments = model.split("/").filter(Boolean);
  const tail = segments[segments.length - 1] ?? model;
  return provider ? `${provider} · ${tail}` : tail;
}

export function ModelPickerPanel({
  theme,
  hostId,
  currentSpec,
  onSelect,
  onClose,
}: ModelPickerProps) {
  const { t } = useTranslation(messages);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<string>("all");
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
          if (models.length === 0) {
            providerIds.push(entry.provider);
            allChoices.push({
              provider: entry.provider,
              modelId: "",
              fullSpec: entry.provider,
              label: entry.provider,
              legacy: false,
            });
            continue;
          }
          providerIds.push(entry.provider);
          for (const m of models) {
            allChoices.push({
              provider: entry.provider,
              modelId: m.id,
              fullSpec: `${entry.provider}/${m.id}`,
              label: m.label || m.id,
              legacy: Boolean(m.legacy),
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

  return (
    <View
      style={{
        width: "100%",
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: 10,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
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
              paddingVertical: 4,
              borderWidth: 0,
              backgroundColor: "transparent",
            },
            inputWebReset,
          ]}
        />
        <Pressable onPress={onClose} style={{ padding: 4 }}>
          <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      {providers.length > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
          <Pressable
            onPress={() => setSelectedProvider("all")}
            style={{
              paddingHorizontal: 8,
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
                fontSize: 11.5,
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
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 6,
                  backgroundColor: active ? theme.colors.surface2 : "transparent",
                }}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11.5,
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

      <ScrollView style={{ maxHeight: 220 }}>
        <View style={{ gap: 2 }}>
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
                    paddingHorizontal: 9,
                    paddingVertical: 7,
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
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
                      {choice.provider}
                    </Text>
                    {active ? (
                      <Icon name="Check" size={12} color={theme.colors.accent} />
                    ) : null}
                  </View>
                </Pressable>
              );
            })
          )}
        </View>
      </ScrollView>
    </View>
  );
}
