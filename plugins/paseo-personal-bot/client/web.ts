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

const BUTTERFLY_STYLE_ID = "paseo-personal-bot-butterfly-style";
const CHAT_POLISH_STYLE_ID = "paseo-personal-bot-chat-polish-style";

/**
 * Injects desktop hover-reveal CSS for quiet message footers (tool summary + reply)
 * so resting chat turns stay completely free of bottom-left micro-text clutter,
 * while touch devices (@media hover: none) keep actions directly accessible.
 */
export function ensureWebChatPolishStyles(): void {
  if (Platform.OS !== "web") return;
  const doc = (globalThis as {
    document?: {
      getElementById?: (id: string) => unknown;
      createElement?: (tag: string) => { id: string; textContent: string };
      head?: { appendChild?: (node: unknown) => void };
    };
  }).document;
  if (!doc?.createElement || !doc?.head?.appendChild) return;
  const css = `
@media (hover: hover) {
  [data-testid="pb-msg-turn"] [data-testid="pb-msg-actions"] {
    opacity: 0;
    pointer-events: none;
    transition: opacity 140ms ease;
  }
  [data-testid="pb-msg-turn"]:hover [data-testid="pb-msg-actions"],
  [data-testid="pb-msg-turn"]:focus-within [data-testid="pb-msg-actions"] {
    opacity: 0.72;
    pointer-events: auto;
  }
  [data-testid="pb-msg-turn"] [data-testid="pb-msg-actions"]:hover {
    opacity: 1;
  }
}
`;
  const existing = doc.getElementById?.(CHAT_POLISH_STYLE_ID) as { textContent?: string } | null;
  if (existing) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }
  const style = doc.createElement("style");
  style.id = CHAT_POLISH_STYLE_ID;
  if (style.textContent !== css) style.textContent = css;
  if (!existing) doc.head.appendChild(style);
}

/**
 * Ensures the GPU-composited Paseo butterfly wing-flutter keyframes exist on Web
 * even if the user hasn't installed paseo-obsidian-prism.
 */
export function ensureWebButterflyStyles(): void {
  if (Platform.OS !== "web") return;
  const doc = (globalThis as {
    document?: {
      getElementById?: (id: string) => unknown;
      createElement?: (tag: string) => { id: string; textContent: string };
      head?: { appendChild?: (node: unknown) => void };
    };
  }).document;
  if (!doc?.createElement || !doc?.head?.appendChild) return;
  const existing = doc.getElementById?.(BUTTERFLY_STYLE_ID) as { id?: string; textContent?: string } | null;
  const style = existing ?? doc.createElement("style");
  if (!existing) style.id = BUTTERFLY_STYLE_ID;
  const css = `
@keyframes pb-butterfly-flutter {
  0%, 100% { transform: perspective(64px) rotateY(0deg) rotateZ(0deg) scaleX(1) scaleY(1) translateY(0px); }
  22% { transform: perspective(64px) rotateY(46deg) rotateZ(-6deg) scaleX(0.76) scaleY(1.06) translateY(-1.1px); }
  42% { transform: perspective(64px) rotateY(8deg) rotateZ(2deg) scaleX(0.96) scaleY(0.98) translateY(0.2px); }
  64% { transform: perspective(64px) rotateY(54deg) rotateZ(-8deg) scaleX(0.70) scaleY(1.08) translateY(-1.5px); }
  84% { transform: perspective(64px) rotateY(12deg) rotateZ(1deg) scaleX(0.95) scaleY(0.99) translateY(-0.2px); }
}
@keyframes pb-orbit-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@keyframes pb-radar-pulse {
  0% { transform: scale(0.95); opacity: 0.72; }
  75% { transform: scale(2.45); opacity: 0; }
  100% { transform: scale(2.45); opacity: 0; }
}
@media (prefers-reduced-motion: no-preference) {
  [data-testid="op-butterfly-flap"] {
    transform-origin: 48% 58%;
    will-change: transform;
    animation: pb-butterfly-flutter 1.35s ease-in-out infinite;
  }
  [data-testid="pb-live-spinner"] {
    will-change: transform;
    animation: pb-orbit-spin 0.92s linear infinite;
  }
  [data-testid="pb-live-radar-ring"] {
    will-change: transform, opacity;
    animation: pb-radar-pulse 1.85s cubic-bezier(0.22, 1, 0.36, 1) infinite;
  }
}
[data-testid="pb-thread-input"],
[data-testid="pb-thread-input"]:focus,
[data-testid="pb-thread-input"]:focus-visible {
  outline: none !important;
  box-shadow: none !important;
  border-color: transparent !important;
}
`;
  // Every flapping butterfly / live spinner mount calls this. Re-assigning textContent and
  // re-appending an existing <style> node invalidates styles for the whole document, so only
  // touch the DOM when the sheet is missing or its CSS actually changed.
  if (existing && style.textContent === css) return;
  style.textContent = css;
  if (!existing) doc.head.appendChild(style);
}
