import {
  getPaseoClient,
  type PluginScreenProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, Platform, Pressable, Text, View } from "react-native";
import { messages } from "./translations";

type PluginTheme = PluginScreenProps["theme"];

export interface ThinkingChoice {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

export interface ProviderSummary {
  id: string;
  label: string;
}

export interface ModelChoice {
  provider: string;
  providerLabel: string;
  modelId: string;
  fullSpec: string;
  label: string;
  legacy: boolean;
  thinkingOptions: ThinkingChoice[];
  defaultThinkingOptionId?: string;
}

function formatProviderLabel(id: string, explicitLabel?: string | null): string {
  if (explicitLabel?.trim()) return explicitLabel.trim();
  if (!id) return "";
  return id.charAt(0).toUpperCase() + id.slice(1);
}

export function useHostModels(hostId: string) {
  const [loading, setLoading] = useState(true);
  const [choices, setChoices] = useState<ModelChoice[]>([]);
  const [providers, setProviders] = useState<ProviderSummary[]>([]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const api = getPaseoClient(hostId);
        const snap = await api.providers.snapshot();
        if (cancelled) return;
        const enabledEntries = (snap.entries ?? []).filter((e) => e.enabled !== false);
        const providerList: ProviderSummary[] = [];
        const allChoices: ModelChoice[] = [];

        for (const entry of enabledEntries) {
          const models = (entry.models ?? []).filter((m) => m.isSelectable !== false);
          // Match Paseo native picker: hide unavailable providers with zero selectable models
          if (models.length === 0) continue;
          const providerLabel = formatProviderLabel(entry.provider, entry.label);
          providerList.push({ id: entry.provider, label: providerLabel });

          for (const m of models) {
            const thinkingOptions: ThinkingChoice[] = (m.thinkingOptions ?? []).map((opt) => ({
              id: opt.id,
              label: opt.label,
              description: opt.description,
              isDefault: opt.isDefault,
            }));
            allChoices.push({
              provider: entry.provider,
              providerLabel,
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
        setProviders(providerList);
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
  providers: ProviderSummary[];
  currentSpec: string;
  compact?: boolean;
  variant?: "popover" | "modal";
  allowClearLabel?: string;
  onClear?: () => void;
  onSelect: (choice: ModelChoice) => void;
  onClose?: () => void;
}

export function ModelPickerPanel({
  theme,
  hostId,
  loading,
  choices,
  providers,
  currentSpec,
  compact = false,
  variant = "popover",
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
  const userChoseProviderRef = useRef(false);
  const [selectedProvider, setSelectedProvider] = useState<string>(() => {
    if (currentProvider && providers.some((p) => p.id === currentProvider)) {
      return currentProvider;
    }
    return providers[0]?.id ?? "all";
  });

  useEffect(() => {
    if (providers.length === 0) return;
    if (!userChoseProviderRef.current) {
      const preferred =
        currentProvider && providers.some((p) => p.id === currentProvider)
          ? currentProvider
          : providers[0]?.id ?? "all";
      if (preferred !== selectedProvider) {
        setSelectedProvider(preferred);
      }
      return;
    }
    if (selectedProvider !== "all" && !providers.some((p) => p.id === selectedProvider)) {
      setSelectedProvider(
        currentProvider && providers.some((p) => p.id === currentProvider)
          ? currentProvider
          : providers[0]?.id ?? "all",
      );
    }
  }, [currentProvider, providers, selectedProvider]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return choices.filter((c) => {
      if (!q && selectedProvider !== "all" && c.provider !== selectedProvider) return false;
      if (!q) return true;
      return (
        c.label.toLowerCase().includes(q) ||
        c.modelId.toLowerCase().includes(q) ||
        c.provider.toLowerCase().includes(q) ||
        c.providerLabel.toLowerCase().includes(q)
      );
    });
  }, [choices, query, selectedProvider]);

  const activeProviderLabel = useMemo(() => {
    if (query.trim()) return t("allProvidersLabel");
    if (selectedProvider === "all") return t("allProvidersLabel");
    return providers.find((p) => p.id === selectedProvider)?.label ?? selectedProvider;
  }, [providers, query, selectedProvider, t]);

  const inputWebReset =
    Platform.OS === "web"
      ? ({ outlineStyle: "none", outlineWidth: 0, boxShadow: "none" } as Record<string, unknown>)
      : null;

  const isModal = variant === "modal";
  const twoColumn = !compact && providers.length > 1;
  const popoverShadow =
    !isModal && Platform.OS === "web"
      ? ({
          boxShadow: "0 18px 48px rgba(0, 0, 0, 0.52), 0 4px 14px rgba(0, 0, 0, 0.28)",
          backdropFilter: "blur(22px)",
        } as Record<string, unknown>)
      : null;

  const modelRows = (
    <ScrollView
      style={{ flex: 1 }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerStyle={{
        paddingVertical: isModal ? 8 : 6,
        paddingHorizontal: isModal ? 10 : 6,
        gap: isModal ? 2 : 1,
      }}
    >
      {allowClearLabel && onClear && !query.trim() ? (
        <Pressable
          onPress={onClear}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 10,
            paddingVertical: 9,
            borderRadius: 8,
            backgroundColor: !currentSpec || pressed ? theme.colors.surface2 : "transparent",
            gap: 8,
            marginBottom: 4,
          })}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 9, flex: 1, minWidth: 0 }}>
            <Icon
              name="Sparkles"
              size={14}
              color={!currentSpec ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 13,
                fontWeight: !currentSpec ? "600" : "500",
              }}
              numberOfLines={1}
            >
              {allowClearLabel}
            </Text>
          </View>
          {!currentSpec ? <Icon name="Check" size={14} color={theme.colors.foregroundMuted} /> : null}
        </Pressable>
      ) : null}

      {loading ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5, padding: 12 }}>
          Loading...
        </Text>
      ) : filtered.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5, padding: 12 }}>
          {t("noModelsFound")}
        </Text>
      ) : (
        filtered.slice(0, 100).map((choice) => {
          const active = choice.fullSpec === currentSpec;
          const showInlineId =
            choice.modelId &&
            choice.label !== choice.modelId &&
            choice.label.length < 28;
          return (
            <Pressable
              key={choice.fullSpec}
              onPress={() => {
                Keyboard.dismiss();
                onSelect(choice);
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: isModal ? 12 : 10,
                paddingVertical: isModal ? 11 : 9,
                borderRadius: isModal ? 10 : 8,
                borderWidth: isModal && active ? 1 : 0,
                borderColor: isModal && active ? theme.colors.border : "transparent",
                backgroundColor: active || pressed ? theme.colors.surface2 : "transparent",
                gap: 8,
              })}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 9,
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {ProviderIcon ? (
                  <View
                    style={{
                      width: 16,
                      height: 16,
                      flexShrink: 0,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <ProviderIcon
                      provider={choice.provider}
                      hostId={hostId}
                      size={14}
                      color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
                    />
                  </View>
                ) : null}
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: 13,
                    fontWeight: active ? "500" : "400",
                    flexShrink: showInlineId ? 0 : 1,
                  }}
                  numberOfLines={1}
                >
                  {choice.label}
                </Text>
                {showInlineId ? (
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 12,
                      opacity: 0.68,
                      flex: 1,
                      minWidth: 0,
                    }}
                    numberOfLines={1}
                  >
                    {choice.modelId}
                  </Text>
                ) : null}
              </View>
              {active ? (
                <View style={{ flexShrink: 0 }}>
                  <Icon name="Check" size={14} color={theme.colors.foregroundMuted} />
                </View>
              ) : null}
            </Pressable>
          );
        })
      )}
    </ScrollView>
  );

  return (
    <View
      style={[
        isModal
          ? {
              flex: 1,
              width: "100%",
              minHeight: 360,
            }
          : {
              width: twoColumn ? 540 : 360,
              maxWidth: "100%",
              height: 380,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              overflow: "hidden",
            },
        popoverShadow,
      ]}
    >
      {/* Top full-width borderless search row matching native Paseo picker */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 9,
          paddingHorizontal: 14,
          paddingVertical: 11,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={t("searchModelPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          autoFocus={Platform.OS === "web" && !compact && !isModal}
          style={[
            {
              flex: 1,
              color: theme.colors.foreground,
              fontSize: 13.5,
              padding: 0,
              borderWidth: 0,
              backgroundColor: "transparent",
            },
            inputWebReset,
          ]}
        />
        {query.length > 0 ? (
          <Pressable onPress={() => setQuery("")} style={{ padding: 2 }}>
            <Icon name="X" size={13.5} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : !isModal && onClose ? (
          <Pressable onPress={onClose} style={{ padding: 2 }}>
            <Icon name="X" size={13.5} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      {/* Main body: Native two-column split on desktop, single-column with compact strip on mobile */}
      {twoColumn ? (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          {/* Left sidebar: strictly fixed 152px width (ScrollView defaults to flexGrow:1 in RNW!) */}
          <View
            style={{
              width: 152,
              flexGrow: 0,
              flexShrink: 0,
              borderRightWidth: 1,
              borderRightColor: theme.colors.border,
            }}
          >
            <ScrollView
              style={{ flex: 1 }}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ paddingVertical: 6, paddingHorizontal: 6, gap: 2 }}
            >
              <Pressable
                onPress={() => {
                  userChoseProviderRef.current = true;
                  setQuery("");
                  setSelectedProvider("all");
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 9,
                  paddingHorizontal: 10,
                  paddingVertical: 9,
                  borderRadius: 8,
                  backgroundColor:
                    selectedProvider === "all" || pressed
                      ? theme.colors.surface2
                      : "transparent",
                })}
              >
                <View style={{ width: 16, height: 16, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                  <Icon
                    name="Layers"
                    size={14}
                    color={
                      selectedProvider === "all"
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted
                    }
                  />
                </View>
                <Text
                  style={{
                    color:
                      selectedProvider === "all"
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted,
                    fontSize: 13,
                    fontWeight: selectedProvider === "all" ? "500" : "400",
                    flex: 1,
                  }}
                  numberOfLines={1}
                >
                  {t("allProvidersLabel")}
                </Text>
              </Pressable>

              <View
                style={{
                  height: 1,
                  backgroundColor: theme.colors.border,
                  marginVertical: 4,
                  marginHorizontal: 6,
                  opacity: 0.6,
                }}
              />

              {providers.map((p) => {
                const active = !query.trim() && selectedProvider === p.id;
                return (
                  <Pressable
                    key={p.id}
                    onPress={() => {
                      userChoseProviderRef.current = true;
                      setQuery("");
                      setSelectedProvider(p.id);
                    }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 9,
                      paddingHorizontal: 10,
                      paddingVertical: 9,
                      borderRadius: 8,
                      backgroundColor: active || pressed ? theme.colors.surface2 : "transparent",
                    })}
                  >
                    {ProviderIcon ? (
                      <View style={{ width: 16, height: 16, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                        <ProviderIcon
                          provider={p.id}
                          hostId={hostId}
                          size={14}
                          color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
                        />
                      </View>
                    ) : null}
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: 13,
                        fontWeight: active ? "500" : "400",
                        flex: 1,
                      }}
                      numberOfLines={1}
                    >
                      {p.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>

          {/* Right pane: Selected provider header + full-height model list */}
          <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
            <View style={{ paddingHorizontal: 16, paddingTop: 10, paddingBottom: 4 }}>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "500",
                }}
              >
                {activeProviderLabel}
              </Text>
            </View>
            {modelRows}
          </View>
        </View>
      ) : (
        <View style={{ flex: 1, minHeight: 0 }}>
          {providers.length > 1 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              style={{
                flexGrow: 0,
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
              }}
              contentContainerStyle={{ gap: 6, paddingHorizontal: 12, paddingVertical: 8 }}
            >
              <Pressable
                onPress={() => {
                  userChoseProviderRef.current = true;
                  Keyboard.dismiss();
                  setSelectedProvider("all");
                }}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 999,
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
                    fontSize: 12,
                    fontWeight: selectedProvider === "all" ? "600" : "400",
                  }}
                >
                  {t("allProvidersLabel")}
                </Text>
              </Pressable>
              {providers.map((p) => {
                const active = selectedProvider === p.id;
                return (
                  <Pressable
                    key={p.id}
                    onPress={() => {
                      userChoseProviderRef.current = true;
                      Keyboard.dismiss();
                      setSelectedProvider(p.id);
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 999,
                      backgroundColor: active ? theme.colors.surface2 : "transparent",
                    }}
                  >
                    {ProviderIcon ? (
                      <ProviderIcon
                        provider={p.id}
                        hostId={hostId}
                        size={12}
                        color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
                      />
                    ) : null}
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {p.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
          {modelRows}
        </View>
      )}
    </View>
  );
}

interface ThinkingPickerProps {
  theme: PluginTheme;
  options: ThinkingChoice[];
  currentId: string;
  variant?: "popover" | "modal";
  onSelect: (option: ThinkingChoice) => void;
  onClose: () => void;
}

export function ThinkingStepSlider({
  theme,
  options,
  currentId,
  onSelect,
}: {
  theme: PluginTheme;
  options: ThinkingChoice[];
  currentId: string;
  onSelect: (option: ThinkingChoice) => void;
}) {
  if (options.length === 0) return null;
  const activeIdx = Math.max(
    0,
    options.findIndex((o) => o.id === currentId),
  );
  const firstLabel = options[0]?.label ?? "";
  const lastLabel = options[options.length - 1]?.label ?? "";
  const fillPercent =
    options.length <= 1 ? 100 : (activeIdx / (options.length - 1)) * 100;

  return (
    <View style={{ gap: 10 }}>
      <View
        style={{
          height: 36,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
          justifyContent: "center",
          position: "relative",
          overflow: "hidden",
        }}
      >
        {/* Filled capsule track up to active thumb (matches Paseo native Agent settings) */}
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            bottom: 0,
            width: `${Math.max(10, Math.min(100, fillPercent))}%`,
            borderRadius: 999,
            backgroundColor: theme.colors.accent,
            opacity: 0.72,
          }}
        />

        {/* Interactive evenly-spaced step targets */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 14,
            height: "100%",
          }}
        >
          {options.map((opt, idx) => {
            const isActive = idx === activeIdx;
            return (
              <Pressable
                key={opt.id}
                onPress={() => onSelect(opt)}
                hitSlop={10}
                style={{
                  flex: 1,
                  height: "100%",
                  alignItems:
                    idx === 0
                      ? "flex-start"
                      : idx === options.length - 1
                        ? "flex-end"
                        : "center",
                  justifyContent: "center",
                }}
              >
                {isActive ? (
                  <View
                    style={{
                      width: 24,
                      height: 24,
                      borderRadius: 999,
                      backgroundColor: "#ffffff",
                      borderWidth: 1,
                      borderColor: "rgba(0,0,0,0.12)",
                    }}
                  />
                ) : (
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 999,
                      backgroundColor:
                        idx < activeIdx
                          ? "rgba(255,255,255,0.65)"
                          : theme.colors.foregroundMuted,
                      opacity: idx < activeIdx ? 0.85 : 0.45,
                    }}
                  />
                )}
              </Pressable>
            );
          })}
        </View>
      </View>

      {options.length > 1 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 2,
          }}
        >
          <Pressable onPress={() => onSelect(options[0]!)} hitSlop={8}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
              {firstLabel}
            </Text>
          </Pressable>
          <Pressable onPress={() => onSelect(options[options.length - 1]!)} hitSlop={8}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
              {lastLabel}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

export function MobileAgentSettingsPanel({
  theme,
  hostId,
  activeProvider,
  currentModelLabel,
  thinkingOptions,
  currentThinkingId,
  currentThinkingLabel,
  onOpenModels,
  onSelectThinking,
}: {
  theme: PluginTheme;
  hostId: string;
  activeProvider: string;
  currentModelLabel: string;
  thinkingOptions: ThinkingChoice[];
  currentThinkingId: string;
  currentThinkingLabel: string;
  onOpenModels: () => void;
  onSelectThinking: (option: ThinkingChoice) => void;
}) {
  const { t } = useTranslation(messages);

  return (
    <View style={{ width: "100%", paddingHorizontal: 14, paddingTop: 10, paddingBottom: 24, gap: 12 }}>
      {/* Model selector row matching Paseo native Agent settings */}
      <Pressable
        onPress={() => {
          Keyboard.dismiss();
          onOpenModels();
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          paddingHorizontal: 14,
          paddingVertical: 14,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
        })}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "500" }}>
          {t("modelRowLabel")}
        </Text>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
            flex: 1,
            justifyContent: "flex-end",
            minWidth: 0,
          }}
        >
          {activeProvider && ProviderIcon ? (
            <View style={{ width: 16, height: 16, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
              <ProviderIcon
                provider={activeProvider}
                hostId={hostId}
                size={14}
                color={theme.colors.foregroundMuted}
              />
            </View>
          ) : null}
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 14,
              flexShrink: 1,
            }}
            numberOfLines={1}
          >
            {currentModelLabel}
          </Text>
          <Icon name="ChevronRight" size={15} color={theme.colors.foregroundMuted} />
        </View>
      </Pressable>

      {/* Thinking stepped track card matching Paseo native Agent settings */}
      {thinkingOptions.length > 0 ? (
        <View
          style={{
            paddingHorizontal: 14,
            paddingVertical: 14,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            gap: 14,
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
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="Sparkles" size={15} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "500" }}>
                {t("thinkingRowLabel")}
              </Text>
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
              {currentThinkingLabel}
            </Text>
          </View>

          <ThinkingStepSlider
            theme={theme}
            options={thinkingOptions}
            currentId={currentThinkingId}
            onSelect={onSelectThinking}
          />
        </View>
      ) : null}
    </View>
  );
}

export function ThinkingPickerPanel({
  theme,
  options,
  currentId,
  variant = "popover",
  onSelect,
  onClose,
}: ThinkingPickerProps) {
  const isModal = variant === "modal";
  const popoverShadow =
    !isModal && Platform.OS === "web"
      ? ({
          boxShadow: "0 18px 48px rgba(0, 0, 0, 0.52), 0 4px 14px rgba(0, 0, 0, 0.28)",
          backdropFilter: "blur(22px)",
        } as Record<string, unknown>)
      : null;

  return (
    <View
      style={[
        isModal
          ? {
              width: "100%",
              padding: 8,
              gap: 3,
            }
          : {
              width: 210,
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
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderRadius: 8,
              backgroundColor: active || pressed ? theme.colors.surface2 : "transparent",
              gap: 8,
            })}
          >
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 13,
                  fontWeight: active ? "500" : "400",
                }}
              >
                {opt.label}
              </Text>
              {opt.description ? (
                <Text
                  style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                  numberOfLines={1}
                >
                  {opt.description}
                </Text>
              ) : null}
            </View>
            {active ? <Icon name="Check" size={14} color={theme.colors.foregroundMuted} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}
