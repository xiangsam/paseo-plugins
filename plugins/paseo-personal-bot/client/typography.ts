import { useEffect, useMemo, useState } from "react";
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
 * - Desktop defaults: base=14, content=15 (lineHeight=21), code=12 (lineHeight=18), maxWidth=820
 * - Native mobile defaults: base=15, content=16 (lineHeight=22), code=12
 * - Web/Desktop dynamically honors Settings -> Appearance overrides (@paseo:app-settings).
 */
export function resolvePaseoTypography(
  compact = false,
  overrides: WebAppearanceOverrides = {},
): PaseoTypography {
  const isNative = Platform.OS === "ios" || Platform.OS === "android";
  const base = overrides.uiBaseFontSize ?? (isNative ? 15 : 14);
  const contentRaw = overrides.contentFontSize ?? (isNative ? 16 : 15);
  const content = compact && !isNative ? base : contentRaw;
  const code = overrides.codeFontSize ?? 12;
  const sm = Math.max(11, base - 2);
  const xs = Math.max(10, base - 3);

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

export function usePaseoTypography(compact = false): PaseoTypography {
  const [overrides, setOverrides] = useState<WebAppearanceOverrides>(() =>
    readWebAppearanceOverrides(),
  );

  useEffect(() => {
    setOverrides(readWebAppearanceOverrides());
    return subscribeWebAppearanceChanges(() => {
      setOverrides(readWebAppearanceOverrides());
    });
  }, []);

  return useMemo(
    () => resolvePaseoTypography(compact, overrides),
    [compact, overrides],
  );
}
