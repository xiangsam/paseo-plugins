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
  lookupMisses.delete(key);
  memoryCache.delete(key);
  memoryCache.set(key, value);
  while (memoryCache.size > MAX_MEMORY_CACHE) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}

// Passive disk-cache lookups. Opening a long conversation mounts hundreds or thousands of
// blocks at once, and each lookup ships the full block text over the RPC socket. Bound
// concurrency, dedupe identical keys, drop requests whose block unmounted before its turn,
// and briefly remember misses so virtualized scroll remounts do not re-send the same text.
const LOOKUP_CONCURRENCY = 6;
const LOOKUP_MISS_TTL_MS = 60_000;
const MAX_LOOKUP_MISSES = 2_000;
const lookupMisses = new Map<string, number>();

interface LookupTask {
  key: string;
  run: () => Promise<ClientCachedResult | null>;
  waiters: Set<(hit: ClientCachedResult | null) => void>;
  started: boolean;
}

const lookupTasks = new Map<string, LookupTask>();
// LIFO: the most recently mounted blocks (bottom of an end-pinned chat, or the rows the user
// just scrolled to) are the ones on screen, so serve them first.
const lookupStack: LookupTask[] = [];
let lookupActive = 0;

function isRecentLookupMiss(key: string): boolean {
  const expiresAt = lookupMisses.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  lookupMisses.delete(key);
  return false;
}

function rememberLookupMiss(key: string): void {
  lookupMisses.delete(key);
  lookupMisses.set(key, Date.now() + LOOKUP_MISS_TTL_MS);
  while (lookupMisses.size > MAX_LOOKUP_MISSES) {
    const oldest = lookupMisses.keys().next().value;
    if (oldest === undefined) break;
    lookupMisses.delete(oldest);
  }
}

function pumpLookups(): void {
  while (lookupActive < LOOKUP_CONCURRENCY && lookupStack.length > 0) {
    const task = lookupStack.pop()!;
    // Skip tasks cancelled (every waiter unmounted) while they were queued
    if (lookupTasks.get(task.key) !== task || task.waiters.size === 0) continue;
    task.started = true;
    lookupActive++;
    // Deferred so even a synchronous throw from run() releases its concurrency slot
    Promise.resolve()
      .then(task.run)
      .then(
        (hit) => {
          if (hit) {
            if (!memoryCache.has(task.key)) setMemoryCache(task.key, hit);
          } else if (!memoryCache.has(task.key)) {
            rememberLookupMiss(task.key);
          }
          return hit;
        },
        () => null,
      )
      .then((hit) => {
        lookupActive--;
        if (lookupTasks.get(task.key) === task) lookupTasks.delete(task.key);
        for (const waiter of task.waiters) waiter(hit);
        pumpLookups();
      });
  }
}

function requestCachedLookup(
  key: string,
  run: () => Promise<ClientCachedResult | null>,
  onResult: (hit: ClientCachedResult | null) => void,
): () => void {
  let task = lookupTasks.get(key);
  if (!task) {
    task = { key, run, waiters: new Set(), started: false };
    lookupTasks.set(key, task);
    lookupStack.push(task);
  }
  const owned = task;
  owned.waiters.add(onResult);
  pumpLookups();
  return () => {
    owned.waiters.delete(onResult);
    if (!owned.started && owned.waiters.size === 0 && lookupTasks.get(key) === owned) {
      lookupTasks.delete(key);
    }
  };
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

const WEB_HOVER_STYLE_ID = "paseo-translate-hover-css";
const GLASS_BACKDROP_FILTER = "blur(16px) saturate(155%)";
let webHoverStylesInjected = false;

function ensureWebHoverStyles(): void {
  if (webHoverStylesInjected) return;
  if (Platform.OS !== "web" || typeof document === "undefined") return;
  webHoverStylesInjected = true;
  const css = [
    // The floating reply hover bar is the only glass surface rendered while hidden. A
    // `backdrop-filter` forces a dedicated compositor layer even at opacity 0, so with one
    // per completed reply a long conversation would carry hundreds of idle backdrop layers.
    // Apply the blur only while revealed; on hover-out, keep it for the 150ms fade so the
    // visible frosted look is identical.
    "[data-testid='paseo-translate-reply'] [data-testid='paseo-translate-hover-bar'] {",
    "  opacity: 0;",
    "  transition: opacity 150ms ease, backdrop-filter 0s linear 150ms, -webkit-backdrop-filter 0s linear 150ms;",
    "}",
    "[data-testid='paseo-translate-reply']:hover [data-testid='paseo-translate-hover-bar'],",
    "[data-testid='paseo-translate-reply']:focus-within [data-testid='paseo-translate-hover-bar'] {",
    `  backdrop-filter: ${GLASS_BACKDROP_FILTER};`,
    `  -webkit-backdrop-filter: ${GLASS_BACKDROP_FILTER};`,
    "  transition: opacity 150ms ease;",
    "}",
    "[data-testid='paseo-translate-reply']:hover [data-testid='paseo-translate-hover-bar'],",
    "[data-testid='paseo-translate-reply']:focus-within [data-testid='paseo-translate-hover-bar'],",
    "[data-testid='paseo-translate-thinking']:hover [data-testid='paseo-translate-hover-bar'],",
    "[data-testid='paseo-translate-thinking']:focus-within [data-testid='paseo-translate-hover-bar'] {",
    "  opacity: 1;",
    "}",
    "[data-testid='paseo-translate-thinking'] [data-testid='paseo-translate-hover-bar'] {",
    "  opacity: 0;",
    "  transition: opacity 150ms ease;",
    "}",
  ].join("\n");
  const existing = document.getElementById(WEB_HOVER_STYLE_ID);
  if (existing) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }
  const style = document.createElement("style");
  style.id = WEB_HOVER_STYLE_ID;
  style.textContent = css;
  document.head.appendChild(style);
}

const PASEO_BUTTERFLY_ICON = {
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 700" fill="none"><path fill="currentColor" d="M291.495 91.399C333.897 104.892 379.155 135.075 416.229 173.191C453.389 211.394 484.429 259.725 495.708 311.251C497.555 319.693 498.865 328.216 499.586 336.776C509.755 326.554 519.867 317.815 529.89 311.547C540.647 304.821 553.808 299.297 568.641 299.785C584.29 300.299 597.395 307.326 607.747 317.632C632.173 341.947 629.612 372.898 619.872 397.936C610.185 422.833 591.557 447.826 572.732 469.124C553.591 490.78 532.713 510.308 516.779 524.318C508.775 531.355 501.936 537.073 497.07 541.052C494.635 543.043 492.689 544.603 491.334 545.679C490.657 546.217 490.126 546.635 489.756 546.926C489.571 547.071 489.425 547.184 489.321 547.265C489.269 547.305 489.227 547.338 489.196 547.362C489.181 547.374 489.168 547.385 489.157 547.393C489.153 547.397 489.147 547.401 489.144 547.403C489.134 547.4 488.837 547.06 473.001 528.499L489.135 547.411C478.157 555.911 462.033 554.334 453.122 543.89C444.213 533.448 445.887 518.094 456.861 509.592C456.863 509.591 456.865 509.588 456.869 509.586C456.88 509.577 456.902 509.561 456.933 509.536C456.997 509.487 457.101 509.404 457.245 509.292C457.533 509.066 457.979 508.715 458.569 508.247C459.749 507.31 461.506 505.901 463.742 504.073C468.216 500.414 474.589 495.088 482.073 488.508C497.114 475.284 516.315 457.282 533.578 437.75C551.157 417.862 565.26 398.01 571.859 381.048C578.403 364.227 575.681 356.302 570.724 351.367C568.928 349.579 567.744 348.902 567.267 348.676C566.888 348.496 566.811 348.52 566.804 348.52C566.605 348.513 563.971 348.537 557.953 352.3C545.161 360.299 528.815 377.492 506.807 403.867C494.927 418.106 481.871 434.435 467.547 451.957C463.709 457.28 459.503 462.538 454.91 467.717L454.702 467.549C420.808 508.347 380.37 553.856 332.335 593.848C301.853 619.226 262.656 622.597 228.642 614.743C194.834 606.936 162.658 587.448 142.217 561.686C108.054 518.631 100.57 469.801 108.223 427.836C115.56 387.606 137.391 351.005 166.502 331.557C161.248 315.813 156.813 299.49 153.519 283.013C142.593 228.368 143.239 167.031 174.28 119.619C186.922 100.31 205.846 89.1535 227.387 85.2773C248.1 81.5504 270.278 84.648 291.495 91.399ZM378.642 206.356C345.773 172.563 307.463 147.917 275.208 137.654C259.096 132.527 246.171 131.514 236.828 133.195C228.314 134.727 222.227 138.497 217.721 145.38C196.712 177.468 193.858 224.004 203.82 273.827C206.532 287.394 210.127 300.834 214.345 313.817C236.45 310.276 260.156 311.463 281.22 317.11C319.621 327.403 357.501 355.419 357.501 405.654C357.501 435.255 339.111 465.136 307.278 473.815C273.211 483.103 238.854 464.822 213.105 427.541C203.716 413.947 194.443 397.766 185.947 379.89C174.028 392.223 163.08 411.953 158.673 436.118C153.128 466.518 158.514 501.286 183.085 532.253C195.993 548.522 217.742 562.031 240.771 567.349C263.594 572.619 284.147 569.24 298.664 557.154C349.383 514.927 390.709 466.547 426.366 422.952C448.879 390.86 453.195 356.06 445.578 321.265C436.703 280.718 411.425 240.06 378.642 206.356ZM306.296 405.722C306.296 384.769 292.223 370.736 267.284 364.051C256.012 361.03 244.156 360.087 233.095 360.771C240.361 375.935 248.168 389.513 255.897 400.704C275.647 429.298 289.989 427.822 293.247 426.934C298.737 425.437 306.296 418.161 306.296 405.722Z"/></svg>`,
} as const;

function cleanPreviewLine(line: string): string {
  return line
    .replace(/^\s*(?:[#>*\-+]+|\d+[.)])\s*/, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Walks lines lazily and stops at the first non-empty one instead of splitting and
// regex-cleaning every line of a (potentially multi-thousand-line) reasoning trace on mount.
// A trailing "\r" from CRLF is whitespace and gets trimmed, so splitting on "\n" alone is
// equivalent to the previous /\r?\n/ split.
function buildThoughtPreview(text: string): string {
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    const firstLine = cleanPreviewLine(text.slice(start, end));
    if (firstLine) {
      return firstLine.length > 92 ? `${firstLine.slice(0, 92)}…` : firstLine;
    }
    start = end + 1;
  }
  return "";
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

  // Passive local disk cache lookup so previously translated blocks restore mode pill immediately.
  // Wait for real settings: looking up with placeholder defaults would send every block's full
  // text twice on a cold open (once for the defaults, again once the real targetLang arrives).
  const settingsReady = settingsState.status === "ready";
  useEffect(() => {
    if (!settingsReady || !featureEnabled || !/\S/.test(text)) return;
    if (memoryCache.has(memKey) || isRecentLookupMiss(memKey)) return;
    const targetLang = settings.targetLang;
    let cancelled = false;
    const cancelLookup = requestCachedLookup(
      memKey,
      () =>
        callLookupCache({ text, sourceType, targetLang }).then((res) =>
          res.found && res.translatedText
            ? {
                translatedText: res.translatedText,
                engineUsed: res.engineUsed,
                modelUsed: res.modelUsed,
                targetLang: res.targetLang ?? targetLang,
                cached: true,
              }
            : null,
        ),
      (hit) => {
        // Never clobber a translation that finished while the passive lookup was queued
        if (!cancelled && hit) setResult((prev) => prev ?? hit);
      },
    );
    return () => {
      cancelled = true;
      cancelLookup();
    };
  }, [callLookupCache, featureEnabled, memKey, settings.targetLang, settingsReady, sourceType, text]);

  useEffect(() => {
    ensureWebHoverStyles();
  }, []);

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

  const uiScale =
    theme.fontSize && theme.fontSize.base > 0
      ? Math.min(1.22, Math.max(0.86, theme.fontSize.base / 14))
      : 1;
  const scaleUi = (px: number) =>
    uiScale === 1 ? px : Math.round(px * uiScale * 2) / 2;
  const thinkingRowFontSize =
    theme.fontSize && theme.fontSize.content > 0
      ? Math.min(17, Math.max(11.5, Math.round((theme.fontSize.content - 1.5) * 2) / 2))
      : 13;

  const glassShadowWeb =
    Platform.OS === "web"
      ? ({
          boxShadow: dark
            ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.09)"
            : "inset 0 0.5px 0 rgba(255, 255, 255, 0.85)",
        } as Record<string, unknown>)
      : null;
  const glassPillWeb = glassShadowWeb
    ? ({
        backdropFilter: GLASS_BACKDROP_FILTER,
        WebkitBackdropFilter: GLASS_BACKDROP_FILTER,
        ...glassShadowWeb,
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
              fontSize: scaleUi(11.5),
              fontWeight: "500",
            }}
          >
            {t("translating")}
          </Text>
        </View>
      );
    }

    if (!result) {
      // Quiet borderless ghost trigger (no pill border/fill) so it never clutters the feed
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("translateButton")}
          onPress={() => void runTranslate(false)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 6,
            paddingVertical: 2.5,
            borderRadius: 6,
            backgroundColor: pressed
              ? withAlpha(theme.colors.foreground, dark ? 0.09 : 0.06)
              : "transparent",
          })}
        >
          <Icon
            name="Languages"
            size={12.5}
            color={theme.colors.foregroundMuted}
          />
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: scaleUi(11.5),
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
                    fontSize: scaleUi(11),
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
            fontSize: scaleUi(10.5),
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
                  fontSize: scaleUi(11),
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
            fontSize: scaleUi(11.5),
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
              fontSize: scaleUi(11),
              fontWeight: "600",
            }}
          >
            {t("retry")}
          </Text>
        </Pressable>
      </View>
    );
  };

  const isControlsPinned = loading || Boolean(result);

  // 1) Completed Thinking / Reasoning block
  if (isReasoning) {
    // Only show the translate control once expanded (or while loading / already translated)
    // so collapsed single-line thinking rows stay 100% clean like Obsidian Prism.
    const showThinkingControls = expanded || isControlsPinned;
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
              gap: 8,
              opacity: pressed ? 0.72 : 1,
            })}
          >
            {expanded ? (
              <Icon
                name="ChevronDown"
                size={14}
                color={theme.colors.foregroundMuted}
              />
            ) : (
              <Icon
                icon={PASEO_BUTTERFLY_ICON}
                size={15}
                color={theme.colors.foregroundMuted}
              />
            )}
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: thinkingRowFontSize,
                fontWeight: "500",
                opacity: 0.82,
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
                  fontSize: thinkingRowFontSize,
                  opacity: 0.56,
                }}
                numberOfLines={1}
              >
                {preview}
              </Text>
            ) : null}
          </Pressable>

          {showThinkingControls ? (
            renderControls()
          ) : Platform.OS === "web" && featureEnabled ? (
            <View testID="paseo-translate-hover-bar">{renderControls()}</View>
          ) : null}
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
  // On desktop web, float the unpinned hover-reveal Translate trigger in the bottom-right
  // corner (`position: "absolute"`) so it adds 0px vertical height below the reply, avoids
  // covering the full-width opening line, and sits naturally near Paseo's bottom action bar.
  const floatHoverOnWeb = !isControlsPinned && Platform.OS === "web";

  return (
    <View
      testID="paseo-translate-reply"
      style={{
        position: "relative",
        alignSelf: "stretch",
        width: "100%",
        minWidth: 0,
        paddingTop: 6,
        paddingBottom: isControlsPinned ? 4 : 0,
        gap: isControlsPinned || errorText ? 6 : 0,
      }}
    >
      {renderMarkdownBody()}
      {renderErrorBar()}
      {featureEnabled ? (
        floatHoverOnWeb ? (
          <View
            testID="paseo-translate-hover-bar"
            style={{
              position: "absolute",
              bottom: 0,
              right: 0,
              zIndex: 5,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: pillBorder,
              backgroundColor: dark
                ? "rgba(22, 25, 36, 0.78)"
                : "rgba(255, 255, 255, 0.88)",
              paddingHorizontal: 3,
              paddingVertical: 1,
              // backdrop-filter for this hidden-until-hover bar is applied by the injected
              // :hover/:focus-within stylesheet (see ensureWebHoverStyles)
              ...(glassShadowWeb ?? {}),
            }}
          >
            {renderControls()}
          </View>
        ) : (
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
        )
      ) : null}
    </View>
  );
}, areTranslateBlockPropsEqual);

// The host deep-clones transformer `data` (JSON round-trip) whenever it re-projects the
// timeline (plugin catalog republish, reconnect, transform identity change), so `item`/`data`
// identities churn for every completed block even though nothing changed. Compare the payload
// by value (string equality) so long conversations do not re-render all N blocks at once.
// `timestamp` is intentionally ignored: the renderer never reads it.
function areTranslateBlockPropsEqual(
  prev: PluginTimelineItemProps<TranslateBlockData>,
  next: PluginTimelineItemProps<TranslateBlockData>,
): boolean {
  return (
    prev.theme === next.theme &&
    prev.agentId === next.agentId &&
    (prev.host === next.host ||
      (prev.host.id === next.host.id && prev.host.label === next.host.label)) &&
    (prev.layout === next.layout ||
      (prev.layout.compact === next.layout.compact &&
        prev.layout.platform === next.layout.platform)) &&
    (prev.item === next.item ||
      (prev.item.kind === next.item.kind &&
        prev.item.version === next.item.version &&
        prev.item.data.sourceType === next.item.data.sourceType &&
        prev.item.data.text === next.item.data.text))
  );
}

// Plain function wrapper required because Paseo's addTimelineRenderer checks typeof Component === "function"
export function TranslateBlockRenderer(
  props: PluginTimelineItemProps<TranslateBlockData>,
) {
  return <TranslateBlockRendererMemo {...props} />;
}
