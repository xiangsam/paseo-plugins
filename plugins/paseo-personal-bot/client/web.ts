import { Platform } from "react-native";

export type SendShortcutMode = "enter" | "mod-enter";

const DRAFT_STORAGE_PREFIX = "paseo-personal-bot:draft:";
const memoryDraftStore = new Map<string, string>();

export function readBotDraft(hostId: string): string {
  if (!hostId) return "";
  const inMem = memoryDraftStore.get(hostId);
  if (inMem !== undefined) return inMem;
  if (Platform.OS === "web") {
    try {
      const storage = (globalThis as { localStorage?: { getItem?: (k: string) => string | null } })
        .localStorage;
      const stored = storage?.getItem?.(`${DRAFT_STORAGE_PREFIX}${hostId}`);
      if (typeof stored === "string") {
        memoryDraftStore.set(hostId, stored);
        return stored;
      }
    } catch {
      // Ignore storage access errors
    }
  }
  return "";
}

export function writeBotDraft(hostId: string, text: string): void {
  if (!hostId) return;
  if (text.length === 0) {
    memoryDraftStore.delete(hostId);
  } else {
    memoryDraftStore.set(hostId, text);
  }
  if (Platform.OS === "web") {
    try {
      const storage = (
        globalThis as {
          localStorage?: {
            setItem?: (k: string, v: string) => void;
            removeItem?: (k: string) => void;
          };
        }
      ).localStorage;
      const key = `${DRAFT_STORAGE_PREFIX}${hostId}`;
      if (text.length === 0) {
        storage?.removeItem?.(key);
      } else {
        storage?.setItem?.(key, text);
      }
    } catch {
      // Ignore storage write errors
    }
  }
}

export interface WebAppearanceOverrides {
  uiBaseFontSize?: number;
  contentFontSize?: number;
  codeFontSize?: number;
  uiFontFamily?: string;
  monoFontFamily?: string;
  contentWidth?: "default" | "wide" | "full" | number;
  sendShortcut?: SendShortcutMode;
}

const APP_SETTINGS_STORAGE_KEY = "@paseo:app-settings";

function asFiniteRange(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < min || value > max) return undefined;
  return value;
}

/**
 * Reads Paseo's client Appearance preferences from web localStorage so Personal Bot
 * matches the user's exact native chat font size, code font size, font stack, and content width.
 * Always returns an empty object on native iOS/Android.
 */
export function readWebAppearanceOverrides(): WebAppearanceOverrides {
  if (Platform.OS !== "web") return {};
  try {
    const storage = (globalThis as { localStorage?: { getItem(key: string): string | null } })
      .localStorage;
    const raw = storage?.getItem(APP_SETTINGS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const settings =
      parsed && typeof parsed.settings === "object" && parsed.settings !== null
        ? (parsed.settings as Record<string, unknown>)
        : parsed;

    const out: WebAppearanceOverrides = {};
    const uiBase = asFiniteRange(settings.uiBaseFontSize, 10, 21);
    const content = asFiniteRange(settings.contentFontSize, 10, 21);
    const code = asFiniteRange(settings.codeFontSize, 9, 22);
    if (uiBase !== undefined) out.uiBaseFontSize = uiBase;
    if (content !== undefined) out.contentFontSize = content;
    if (code !== undefined) out.codeFontSize = code;

    if (typeof settings.uiFontFamily === "string" && settings.uiFontFamily.trim()) {
      out.uiFontFamily = settings.uiFontFamily.trim();
    }
    if (typeof settings.monoFontFamily === "string" && settings.monoFontFamily.trim()) {
      out.monoFontFamily = settings.monoFontFamily.trim();
    }
    if (
      settings.contentWidth === "default" ||
      settings.contentWidth === "wide" ||
      settings.contentWidth === "full" ||
      (typeof settings.contentWidth === "number" && Number.isFinite(settings.contentWidth))
    ) {
      out.contentWidth = settings.contentWidth;
    }
    if (settings.sendShortcut === "enter" || settings.sendShortcut === "mod-enter") {
      out.sendShortcut = settings.sendShortcut;
    }
    return out;
  } catch {
    return {};
  }
}

export function subscribeWebAppearanceChanges(onChange: () => void): () => void {
  if (Platform.OS !== "web") return () => {};
  const win = globalThis as {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  if (typeof win.addEventListener !== "function" || typeof win.removeEventListener !== "function") {
    return () => {};
  }
  const handler = () => onChange();
  win.addEventListener("storage", handler);
  win.addEventListener("focus", handler);
  return () => {
    win.removeEventListener?.("storage", handler);
    win.removeEventListener?.("focus", handler);
  };
}

/**
 * Tracks web CJK/IME composition state globally (with a short post-compositionend
 * grace window for macOS Safari/Chromium IMEs where compositionend fires right
 * before the committing Enter keydown event).
 */
export function subscribeWebImeComposition(callbacks: {
  onStart: () => void;
  onEnd: () => void;
}): () => void {
  if (Platform.OS !== "web") return () => {};
  const doc = (globalThis as {
    document?: {
      addEventListener?: (type: string, listener: () => void, capture?: boolean) => void;
      removeEventListener?: (type: string, listener: () => void, capture?: boolean) => void;
    };
  }).document;
  if (!doc?.addEventListener || !doc?.removeEventListener) return () => {};
  const onStart = () => callbacks.onStart();
  const onEnd = () => callbacks.onEnd();
  doc.addEventListener("compositionstart", onStart, true);
  doc.addEventListener("compositionend", onEnd, true);
  return () => {
    doc.removeEventListener?.("compositionstart", onStart, true);
    doc.removeEventListener?.("compositionend", onEnd, true);
  };
}
