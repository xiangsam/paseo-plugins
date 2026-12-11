import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  Markdown,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  Text,
  View,
} from "react-native";
import {
  DEFAULT_TRANSLATE_SETTINGS,
  lookupCachedTranslationRpc,
  translateSettings,
  translateTextRpc,
  type TranslateBlockData,
} from "../shared/contracts";
import { messages } from "./translations";

type ViewMode = "original" | "translated" | "bilingual";

interface ClientCachedResult {
  translatedText: string;
  engineUsed?: "openai" | "anthropic" | "free";
  modelUsed?: string;
  targetLang: string;
  cached?: boolean;
}

// Fast in-memory cache across React remounts / virtualized timeline scrolls
const memoryCache = new Map<string, ClientCachedResult>();
const MAX_MEMORY_CACHE = 400;

function fastFingerprint(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function makeMemoryKey(
  hostId: string,
  sourceType: TranslateBlockData["sourceType"],
  targetLang: string,
  engineSig: string,
  text: string,
): string {
  return `${hostId}|${sourceType}|${targetLang}|${engineSig}|${fastFingerprint(text)}`;
}

function setMemoryCache(key: string, value: ClientCachedResult): void {
  memoryCache.delete(key);
  memoryCache.set(key, value);
  while (memoryCache.size > MAX_MEMORY_CACHE) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}

function isDarkSurface(hex: string | undefined): boolean {
  if (!hex || !hex.startsWith("#")) return true;
  const raw = hex.slice(1);
  const full =
    raw.length === 3
      ? raw
          .split("")
          .map((c) => c + c)
          .join("")
      : raw.slice(0, 6);
  const n = Number.parseInt(full, 16);
  if (!Number.isFinite(n)) return true;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (r * 299 + g * 587 + b * 114) / 1000 < 140;
}

function withAlpha(hex: string, alpha: number): string {
  if (!hex || !hex.startsWith("#")) return hex;
  const raw = hex.slice(1);
  const full =
    raw.length === 3
      ? raw
          .split("")
          .map((c) => c + c)
          .join("")
      : raw.slice(0, 6);
  const n = Number.parseInt(full, 16);
  if (!Number.isFinite(n)) return hex;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function buildThoughtPreview(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[#>*\-+]+|\d+[.)])\s*/, "").trim())
    .find((l) => l.length > 0);
  if (!firstLine) return "";
  return firstLine.length > 92 ? `${firstLine.slice(0, 92)}…` : firstLine;
}

const TranslateBlockRendererMemo = memo(function TranslateBlockRendererInner({
  item,
  theme,
  host,
  layout,
}: PluginTimelineItemProps<TranslateBlockData>) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const settingsState = useSettings(translateSettings);
  const settings =
    settingsState.status === "ready" ? settingsState.values : DEFAULT_TRANSLATE_SETTINGS;

  const callTranslate = useRpc(translateTextRpc);
  const callLookupCache = useRpc(lookupCachedTranslationRpc);

  const { sourceType, text } = item.data;
  const isReasoning = sourceType === "reasoning";
  const featureEnabled = isReasoning
    ? settings.enableOnReasoning
    : settings.enableOnAssistant;

  const engineSig = `${settings.engine}:${settings.model}:${settings.preserveTechnicalTerms ? "1" : "0"}`;
  const memKey = useMemo(
    () => makeMemoryKey(host.id, sourceType, settings.targetLang, engineSig, text),
    [engineSig, host.id, settings.targetLang, sourceType, text],
  );

  const [result, setResult] = useState<ClientCachedResult | null>(
    () => memoryCache.get(memKey) ?? null,
  );
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    memoryCache.has(memKey) ? settings.defaultDisplayMode : "original",
  );
  const [expanded, setExpanded] = useState<boolean>(() =>
    isReasoning ? settings.autoExpandReasoning : true,
  );
  const preview = useMemo(
    () => (isReasoning ? buildThoughtPreview(text) : ""),
    [isReasoning, text],
  );
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync in-memory state if memKey changes (e.g. settings targetLang/engine updated)
  useEffect(() => {
    const hit = memoryCache.get(memKey) ?? null;
    setResult(hit);
    setViewMode(hit ? settings.defaultDisplayMode : "original");
    setErrorText(null);
  }, [memKey, settings.defaultDisplayMode]);

  // Passive local disk cache lookup so previously translated blocks restore mode pill immediately
  useEffect(() => {
    if (!featureEnabled || memoryCache.has(memKey) || !text.trim()) return;
    let cancelled = false;
    void callLookupCache({
      text,
      sourceType,
      targetLang: settings.targetLang,
    })
      .then((res) => {
        if (cancelled || !res.found || !res.translatedText) return;
        const cachedObj: ClientCachedResult = {
          translatedText: res.translatedText,
          engineUsed: res.engineUsed,
          modelUsed: res.modelUsed,
          targetLang: res.targetLang ?? settings.targetLang,
          cached: true,
        };
        setMemoryCache(memKey, cachedObj);
        setResult(cachedObj);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [callLookupCache, featureEnabled, memKey, settings.targetLang, sourceType, text]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const dark = isDarkSurface(theme.colors.surface0);

  const runTranslate = useCallback(
    async (forceRefresh = false) => {
      if (loading) return;
      if (isReasoning && !expanded) {
        setExpanded(true);
      }
      if (!forceRefresh && result) {
        setViewMode((prev) =>
          prev === "original" ? settings.defaultDisplayMode : prev,
        );
        return;
      }

      setLoading(true);
      setErrorText(null);
      try {
        const res = await callTranslate({
          text,
          sourceType,
          targetLang: settings.targetLang,
          forceRefresh,
        });
        if (!res.ok || !res.translatedText) {
          setErrorText(res.error ?? "Translation failed.");
          return;
        }
        const next: ClientCachedResult = {
          translatedText: res.translatedText,
          engineUsed: res.engineUsed,
          modelUsed: res.modelUsed,
          targetLang: res.targetLang,
          cached: res.cached,
        };
        setMemoryCache(memKey, next);
        setResult(next);
        setViewMode((prev) =>
          prev === "original" ? settings.defaultDisplayMode : prev,
        );
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [
      callTranslate,
      expanded,
      isReasoning,
      loading,
      memKey,
      result,
      settings.defaultDisplayMode,
      settings.targetLang,
      sourceType,
      text,
    ],
  );

  const handleCopyTranslated = useCallback(async () => {
    if (!result?.translatedText) return;
    try {
      await copyText(result.translatedText);
      setCopied(true);
      toast.show(t("copied"), { variant: "success", durationMs: 1800 });
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard denial
    }
  }, [result?.translatedText, t, toast]);

  const pillSurface = dark ? "rgba(255, 255, 255, 0.055)" : "rgba(15, 23, 42, 0.045)";
  const pillBorder = dark ? "rgba(255, 255, 255, 0.10)" : "rgba(15, 23, 42, 0.09)";
  const activeSegBg = withAlpha(theme.colors.accent, dark ? 0.22 : 0.14);
  const activeSegBorder = withAlpha(theme.colors.accent, dark ? 0.42 : 0.34);

  const glassPillWeb =
    Platform.OS === "web"
      ? ({
          backdropFilter: "blur(16px) saturate(155%)",
          WebkitBackdropFilter: "blur(16px) saturate(155%)",
          boxShadow: dark
            ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.09)"
            : "inset 0 0.5px 0 rgba(255, 255, 255, 0.85)",
        } as Record<string, unknown>)
      : null;

  const renderControls = () => {
    if (!featureEnabled) return null;

    if (loading) {
      return (
        <View
          style={[
            {
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 9,
              paddingVertical: 3.5,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: withAlpha(theme.colors.accent, 0.35),
              backgroundColor: withAlpha(theme.colors.accent, dark ? 0.14 : 0.09),
            },
            glassPillWeb,
          ]}
        >
          <ActivityIndicator size="small" color={theme.colors.accent} />
          <Text
            style={{
              color: theme.colors.accent,
              fontSize: 11.5,
              fontWeight: "500",
            }}
          >
            {t("translating")}
          </Text>
        </View>
      );
    }

    if (!result) {
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("translateButton")}
          onPress={() => void runTranslate(false)}
          style={({ pressed }) => [
            {
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 9,
              paddingVertical: 3.5,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: pressed ? activeSegBorder : pillBorder,
              backgroundColor: pressed ? activeSegBg : pillSurface,
            },
            glassPillWeb,
          ]}
        >
          <Icon name="Languages" size={12.5} color={theme.colors.foregroundMuted} />
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11.5,
              fontWeight: "500",
            }}
          >
            {t("translateButton")}
          </Text>
        </Pressable>
      );
    }

    const modes: Array<{ key: ViewMode; label: string }> = [
      { key: "translated", label: t("modeTranslated") },
      { key: "bilingual", label: t("modeBilingual") },
      { key: "original", label: t("modeOriginal") },
    ];

    const engineBadge =
      result.engineUsed === "free"
        ? t("engineBadgeFree")
        : result.modelUsed
          ? result.modelUsed.split("/").pop() ?? t("engineBadgeLlm")
          : t("engineBadgeLlm");

    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        }}
      >
        <View
          style={[
            {
              flexDirection: "row",
              alignItems: "center",
              padding: 2,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: pillBorder,
              backgroundColor: pillSurface,
              gap: 2,
            },
            glassPillWeb,
          ]}
        >
          {modes.map((m) => {
            const active = viewMode === m.key;
            return (
              <Pressable
                key={m.key}
                accessibilityRole="button"
                onPress={() => {
                  if (isReasoning && !expanded) setExpanded(true);
                  setViewMode(m.key);
                }}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 2.5,
                  borderRadius: 999,
                  borderWidth: active ? 1 : 0,
                  borderColor: active ? activeSegBorder : "transparent",
                  backgroundColor: active
                    ? activeSegBg
                    : pressed
                      ? withAlpha(theme.colors.foreground, 0.06)
                      : "transparent",
                })}
              >
                <Text
                  style={{
                    color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: active ? "600" : "500",
                  }}
                >
                  {m.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("copyTranslated")}
          onPress={() => void handleCopyTranslated()}
          style={({ pressed }) => [
            {
              width: 24,
              height: 24,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
              borderColor: pillBorder,
              backgroundColor: pressed ? activeSegBg : pillSurface,
            },
            glassPillWeb,
          ]}
        >
          <Icon
            name={copied ? "Check" : "Copy"}
            size={11.5}
            color={copied ? theme.colors.statusSuccess : theme.colors.foregroundMuted}
          />
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("retranslate")}
          onPress={() => void runTranslate(true)}
          style={({ pressed }) => [
            {
              width: 24,
              height: 24,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
              borderColor: pillBorder,
              backgroundColor: pressed ? activeSegBg : pillSurface,
            },
            glassPillWeb,
          ]}
        >
          <Icon name="RefreshCw" size={11} color={theme.colors.foregroundMuted} />
        </Pressable>

        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 10.5,
            opacity: 0.72,
          }}
          numberOfLines={1}
        >
          {engineBadge}
        </Text>
      </View>
    );
  };

  const renderMarkdownBody = () => {
    if (viewMode === "translated" && result?.translatedText) {
      return (
        <View style={{ alignSelf: "stretch", width: "100%", minWidth: 0 }}>
          <Markdown>{result.translatedText}</Markdown>
        </View>
      );
    }

    if (viewMode === "bilingual" && result?.translatedText) {
      return (
        <View style={{ alignSelf: "stretch", width: "100%", minWidth: 0, gap: 10 }}>
          <View style={{ alignSelf: "stretch", width: "100%", minWidth: 0 }}>
            <Markdown>{text}</Markdown>
          </View>
          <View
            style={[
              {
                alignSelf: "stretch",
                width: "100%",
                minWidth: 0,
                borderRadius: 11,
                borderWidth: 1,
                borderColor: withAlpha(theme.colors.accent, dark ? 0.24 : 0.2),
                borderLeftWidth: 2.5,
                borderLeftColor: theme.colors.accent,
                backgroundColor: dark
                  ? "rgba(255, 255, 255, 0.032)"
                  : "rgba(15, 23, 42, 0.028)",
                paddingHorizontal: 12,
                paddingVertical: 10,
                gap: 6,
              },
            ]}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <Icon name="Languages" size={11.5} color={theme.colors.accent} />
              <Text
                style={{
                  color: theme.colors.accent,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {t("bilingualBadge")}
              </Text>
            </View>
            <View style={{ alignSelf: "stretch", width: "100%", minWidth: 0 }}>
              <Markdown>{result.translatedText}</Markdown>
            </View>
          </View>
        </View>
      );
    }

    return (
      <View style={{ alignSelf: "stretch", width: "100%", minWidth: 0 }}>
        <Markdown>{text}</Markdown>
      </View>
    );
  };

  const renderErrorBar = () => {
    if (!errorText) return null;
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: withAlpha(theme.colors.statusDanger, 0.35),
          backgroundColor: withAlpha(theme.colors.statusDanger, dark ? 0.12 : 0.08),
        }}
      >
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            color: theme.colors.statusDanger,
            fontSize: 11.5,
          }}
        >
          {errorText}
        </Text>
        <Pressable
          onPress={() => void runTranslate(true)}
          style={{
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 999,
            backgroundColor: withAlpha(theme.colors.statusDanger, 0.16),
          }}
        >
          <Text
            style={{
              color: theme.colors.statusDanger,
              fontSize: 11,
              fontWeight: "600",
            }}
          >
            {t("retry")}
          </Text>
        </Pressable>
      </View>
    );
  };

  // 1) Completed Thinking / Reasoning block
  if (isReasoning) {
    return (
      <View
        testID="paseo-translate-thinking"
        style={
          expanded
            ? {
                alignSelf: "stretch",
                width: "100%",
                minWidth: 0,
                marginVertical: 4,
                borderRadius: 11,
                borderWidth: 1,
                borderColor: dark ? "rgba(255, 255, 255, 0.085)" : "rgba(15, 23, 42, 0.08)",
                backgroundColor: dark
                  ? "rgba(255, 255, 255, 0.028)"
                  : "rgba(15, 23, 42, 0.024)",
                overflow: "hidden",
              }
            : {
                alignSelf: "stretch",
                width: "100%",
                minWidth: 0,
                marginVertical: 2,
              }
        }
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: expanded ? 12 : 0,
            paddingVertical: expanded ? 8 : 3,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? t("collapseThought") : t("expandThought")}
            onPress={() => setExpanded((e) => !e)}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              opacity: pressed ? 0.72 : 1,
            })}
          >
            <Icon
              name={expanded ? "ChevronDown" : "ChevronRight"}
              size={13.5}
              color={theme.colors.foregroundMuted}
            />
            <Icon name="Sparkles" size={12.5} color={theme.colors.foregroundMuted} />
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12.5,
                fontWeight: "500",
                opacity: 0.85,
                flexShrink: 0,
              }}
            >
              {t("thoughtLabel")}
            </Text>
            {!expanded && preview ? (
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: theme.colors.foregroundMuted,
                  fontSize: 12.5,
                  opacity: 0.56,
                }}
                numberOfLines={1}
              >
                {preview}
              </Text>
            ) : null}
          </Pressable>

          {renderControls()}
        </View>

        {expanded ? (
          <View
            style={{
              alignSelf: "stretch",
              width: "100%",
              minWidth: 0,
              paddingHorizontal: layout.compact ? 10 : 12,
              paddingTop: 8,
              paddingBottom: 11,
              borderTopWidth: 1,
              borderTopColor: dark
                ? "rgba(255, 255, 255, 0.06)"
                : "rgba(15, 23, 42, 0.06)",
              gap: 8,
            }}
          >
            {renderErrorBar()}
            <View
              style={{
                alignSelf: "stretch",
                width: "100%",
                minWidth: 0,
                opacity: 0.9,
              }}
            >
              {renderMarkdownBody()}
            </View>
          </View>
        ) : errorText ? (
          <View style={{ paddingTop: 4 }}>
            {renderErrorBar()}
          </View>
        ) : null}
      </View>
    );
  }

  // 2) Completed Assistant Reply block
  return (
    <View
      style={{
        alignSelf: "stretch",
        width: "100%",
        minWidth: 0,
        paddingVertical: 8,
        gap: 8,
      }}
    >
      {renderMarkdownBody()}
      {renderErrorBar()}
      {featureEnabled ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-start",
            paddingTop: 2,
          }}
        >
          {renderControls()}
        </View>
      ) : null}
    </View>
  );
});

// Plain function wrapper required because Paseo's addTimelineRenderer checks typeof Component === "function"
export function TranslateBlockRenderer(
  props: PluginTimelineItemProps<TranslateBlockData>,
) {
  return <TranslateBlockRendererMemo {...props} />;
}
