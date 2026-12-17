import { Platform } from "react-native";

export const THREAD_READ_STORAGE_KEY = "paseo-personal-bot:thread-read-at";
export const DECISION_READ_STORAGE_KEY = "paseo-personal-bot:decision-read";

interface LocalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const threadReadMemoryCache = new Map<string, number>();
const decisionReadMemoryCache = new Map<string, number>();
let liveUnreadDecisionKeys: string[] | null = null;

type SidebarStateListener = () => void;
const listeners = new Set<SidebarStateListener>();

function getWebStorage(): LocalStorageLike | undefined {
  if (Platform.OS !== "web") return undefined;
  return (globalThis as { localStorage?: LocalStorageLike }).localStorage;
}

export function notifySidebarReadStateChanged(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeSidebarReadState(listener: SidebarStateListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function loadPersistedThreadReadAt(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of threadReadMemoryCache.entries()) out[k] = v;
  try {
    const raw = getWebStorage()?.getItem(THREAD_READ_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v)) {
            out[k] = v;
            threadReadMemoryCache.set(k, v);
          }
        }
      }
    }
  } catch {
    // Ignore storage failures
  }
  return out;
}

export function savePersistedThreadReadAt(map: Record<string, number>): void {
  for (const [k, v] of Object.entries(map)) {
    threadReadMemoryCache.set(k, v);
  }
  try {
    getWebStorage()?.setItem(THREAD_READ_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage failures
  }
  notifySidebarReadStateChanged();
}

export function loadPersistedDecisionRead(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of decisionReadMemoryCache.entries()) out[k] = v;
  try {
    const raw = getWebStorage()?.getItem(DECISION_READ_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v)) {
            out[k] = v;
            decisionReadMemoryCache.set(k, v);
          }
        }
      }
    }
  } catch {
    // Ignore storage failures
  }
  return out;
}

export function savePersistedDecisionRead(map: Record<string, number>): void {
  const entries = Object.entries(map)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, 200);
  const trimmed: Record<string, number> = {};
  decisionReadMemoryCache.clear();
  for (const [k, v] of entries) {
    trimmed[k] = v;
    decisionReadMemoryCache.set(k, v);
  }
  try {
    getWebStorage()?.setItem(DECISION_READ_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage failures
  }
  notifySidebarReadStateChanged();
}

export function getLiveUnreadDecisionKeys(): readonly string[] | null {
  return liveUnreadDecisionKeys;
}

export function setLiveUnreadDecisionKeys(keys: readonly string[] | null): void {
  const next = keys ? [...keys] : null;
  const same =
    next === null
      ? liveUnreadDecisionKeys === null
      : liveUnreadDecisionKeys !== null &&
        next.length === liveUnreadDecisionKeys.length &&
        next.every((k, i) => k === liveUnreadDecisionKeys![i]);
  if (same) return;
  liveUnreadDecisionKeys = next;
  notifySidebarReadStateChanged();
}
