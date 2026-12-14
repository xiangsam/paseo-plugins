import type { PluginFontSizes } from "@getpaseo/plugin";
import { useMemo, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  readWebAppearanceOverrides,
  type SendShortcutMode,
  subscribeWebAppearanceChanges,
  type WebAppearanceOverrides,
} from "./web";

export interface PaseoTypography {
  base: number;
  sm: number;
  xs: number;
  content: number;
  contentLineHeight: number;
  code: number;
  codeLineHeight: number;
  headingSize: (level: number) => number;
  headingLineHeight: (level: number) => number;
  uiFontFamily?: string;
  monoFontFamily: string;
  contentMaxWidth?: number;
  sendShortcut: SendShortcutMode;
}

const DEFAULT_MONO_FONT =
  Platform.select({
    ios: "Menlo",
    android: "monospace",
    default:
      "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
  }) ?? "monospace";

/**
 * Matches Paseo's native typography scale:
 * - Paseo 0.21+ supplies `theme.fontSize` directly from Settings -> Appearance (Desktop & Mobile).
 * - Falls back to Desktop defaults (base=14, content=15, code=12) / Mobile defaults (base=15, content=16, code=12)
 *   plus Web appearance overrides (@paseo:app-settings) for font families, content width, and send shortcut.
 */
export function resolvePaseoTypography(
  compact = false,
  overrides: WebAppearanceOverrides = {},
  themeFontSize?: PluginFontSizes,
): PaseoTypography {
  const isNative = Platform.OS === "ios" || Platform.OS === "android";
  const base =
    (typeof themeFontSize?.base === "number" && themeFontSize.base > 0
      ? themeFontSize.base
      : undefined) ??
    overrides.uiBaseFontSize ??
    (isNative ? 15 : 14);
  const contentRaw =
    (typeof themeFontSize?.content === "number" && themeFontSize.content > 0
      ? themeFontSize.content
      : undefined) ??
    overrides.contentFontSize ??
    (isNative ? 16 : 15);
  const content = compact && !isNative ? base : contentRaw;
  const code =
    (typeof themeFontSize?.code === "number" && themeFontSize.code > 0
      ? themeFontSize.code
      : undefined) ??
    overrides.codeFontSize ??
    12;
  const sm =
    (typeof themeFontSize?.sm === "number" && themeFontSize.sm > 0
      ? themeFontSize.sm
      : undefined) ?? Math.max(11, base - 2);
  const xs = Math.max(10, Math.round((sm - 1) * 2) / 2);

  const headingScale = (level: number) => {
    switch (level) {
      case 1:
        return 1.6;
      case 2:
        return 1.4;
      case 3:
        return 1.2;
      case 4:
        return 1.1;
      default:
        return 1.0;
    }
  };

  let contentMaxWidth: number | undefined = 820;
  if (overrides.contentWidth === "wide") {
    contentMaxWidth = 1200;
  } else if (overrides.contentWidth === "full") {
    contentMaxWidth = undefined;
  } else if (typeof overrides.contentWidth === "number") {
    contentMaxWidth = Math.max(600, Math.min(4000, overrides.contentWidth));
  }

  return {
    base,
    sm,
    xs,
    content,
    contentLineHeight: Math.round(content * 1.4),
    code,
    codeLineHeight: Math.round(code * 1.5),
    headingSize: (level) => Math.round(content * headingScale(level)),
    headingLineHeight: (level) => Math.round(content * headingScale(level) * 1.3),
    uiFontFamily: overrides.uiFontFamily,
    monoFontFamily: overrides.monoFontFamily || DEFAULT_MONO_FONT,
    contentMaxWidth,
    sendShortcut: overrides.sendShortcut ?? "enter",
  };
}

function sameOverrides(a: WebAppearanceOverrides, b: WebAppearanceOverrides): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a) as Array<keyof WebAppearanceOverrides>;
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((k) => a[k] === b[k]);
}

// One shared appearance store for every typography consumer (each MarkdownView bubble calls
// this hook). Previously every mounted bubble registered its own window focus/storage
// listeners and re-parsed localStorage on every window focus, producing a fresh overrides
// object that re-rendered the entire long-context transcript on each focus.
let sharedOverrides: WebAppearanceOverrides | null = null;
let sharedUnsubscribe: (() => void) | null = null;
const sharedListeners = new Set<() => void>();
const resolvedTypographyCache = new Map<string, PaseoTypography>();

function getSharedOverrides(): WebAppearanceOverrides {
  if (sharedOverrides === null) sharedOverrides = readWebAppearanceOverrides();
  return sharedOverrides;
}

function refreshSharedOverrides(): void {
  const next = readWebAppearanceOverrides();
  if (sharedOverrides !== null && sameOverrides(sharedOverrides, next)) return;
  sharedOverrides = next;
  resolvedTypographyCache.clear();
  for (const listener of Array.from(sharedListeners)) listener();
}

function subscribeSharedOverrides(listener: () => void): () => void {
  sharedListeners.add(listener);
  if (!sharedUnsubscribe) {
    sharedUnsubscribe = subscribeWebAppearanceChanges(refreshSharedOverrides);
    // Pick up preference changes made while no consumer was mounted.
    refreshSharedOverrides();
  }
  return () => {
    sharedListeners.delete(listener);
    if (sharedListeners.size === 0 && sharedUnsubscribe) {
      sharedUnsubscribe();
      sharedUnsubscribe = null;
    }
  };
}

export function usePaseoTypography(
  compact = false,
  themeFontSize?: PluginFontSizes,
): PaseoTypography {
  const overrides = useSyncExternalStore(
    subscribeSharedOverrides,
    getSharedOverrides,
    getSharedOverrides,
  );
  const fontBase = themeFontSize?.base;
  const fontSm = themeFontSize?.sm;
  const fontContent = themeFontSize?.content;
  const fontCode = themeFontSize?.code;

  return useMemo(() => {
    const cacheKey = `${compact ? 1 : 0}:${fontBase ?? ""}:${fontSm ?? ""}:${fontContent ?? ""}:${fontCode ?? ""}`;
    if (overrides !== sharedOverrides) {
      return resolvePaseoTypography(compact, overrides, themeFontSize);
    }
    let resolved = resolvedTypographyCache.get(cacheKey);
    if (!resolved) {
      resolved = resolvePaseoTypography(compact, overrides, themeFontSize);
      if (resolvedTypographyCache.size > 32) {
        resolvedTypographyCache.clear();
      }
      resolvedTypographyCache.set(cacheKey, resolved);
    }
    return resolved;
  }, [compact, fontBase, fontCode, fontContent, fontSm, overrides, themeFontSize]);
}
