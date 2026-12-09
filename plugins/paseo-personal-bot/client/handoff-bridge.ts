import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  getManagedSessionsRpc,
  handOffSessionRpc,
  releaseSessionRpc,
  syncSessionOwnershipRpc,
} from "../shared/contracts";

export interface HandOffSessionPayload {
  hostId: string;
  hostLabel?: string;
  workspaceId?: string;
  workspaceName?: string;
  agentId: string;
  taskTitle?: string;
  provider?: string;
}

export interface HandOffSessionResult {
  ok: boolean;
  managed?: boolean;
  mode?: "watching_live" | "synced_idle";
  error?: string;
}

export interface SyncOwnershipPayload {
  hostId: string;
  agentId: string;
  status?: string;
  latestUserMessage?: string;
}

export interface PersonalBotHandoffBridge {
  readonly botHostId: string;
  readonly botName: string;
  isManaged(hostId: string, agentId: string): boolean;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
  syncOwnership(input: SyncOwnershipPayload): Promise<boolean>;
  handOff(input: HandOffSessionPayload): Promise<HandOffSessionResult>;
  release(hostId: string, agentId: string): Promise<HandOffSessionResult>;
}

export const HANDOFF_BRIDGE_GLOBAL_KEY = "__paseoPersonalBotHandoffBridge";
const HANDOFF_BRIDGE_LAST_HOST_KEY = "__paseoPersonalBotLastHostId";
export const HANDOFF_BRIDGE_EVENT = "paseo-personal-bot:handoff-bridge-changed";

function notifyBridgeAvailability(): void {
  try {
    const g = globalThis as {
      dispatchEvent?: (ev: Event) => boolean;
      Event?: new (type: string) => Event;
    };
    if (typeof g.dispatchEvent === "function" && typeof g.Event === "function") {
      g.dispatchEvent(new g.Event(HANDOFF_BRIDGE_EVENT));
    }
  } catch {
    // Ignore on environments without EventTarget
  }
}

export function getPersonalBotHandoffBridge(): PersonalBotHandoffBridge | null {
  const g = globalThis as Record<string, unknown>;
  const candidate = g[HANDOFF_BRIDGE_GLOBAL_KEY];
  return candidate && typeof candidate === "object"
    ? (candidate as PersonalBotHandoffBridge)
    : null;
}

export function installPersonalBotHandoffBridge(client: PluginClientContext): () => void {
  const g = globalThis as Record<string, unknown>;
  let disposed = false;
  let botHostId =
    typeof g[HANDOFF_BRIDGE_LAST_HOST_KEY] === "string"
      ? (g[HANDOFF_BRIDGE_LAST_HOST_KEY] as string)
      : "";
  let botName = "Vesper";
  let managedKeys = new Set<string>();
  let inflightRefresh: Promise<void> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // Ignore subscriber errors
      }
    }
  };

  const refresh = async (): Promise<void> => {
    if (disposed) return;
    if (inflightRefresh) return inflightRefresh;
    inflightRefresh = (async () => {
      try {
        const res = await client.rpc(getManagedSessionsRpc, {});
        if (disposed) return;
        const prevHostId = botHostId;
        const nextHostId = res.botHostId || botHostId;
        const nextBotName = res.botName?.trim() || botName;
        const nextSet = new Set(res.managedKeys ?? []);
        const changed =
          nextHostId !== botHostId ||
          nextBotName !== botName ||
          nextSet.size !== managedKeys.size ||
          [...nextSet].some((k) => !managedKeys.has(k));
        botHostId = nextHostId;
        if (nextHostId) {
          g[HANDOFF_BRIDGE_LAST_HOST_KEY] = nextHostId;
        }
        botName = nextBotName;
        managedKeys = nextSet;
        if (nextHostId && nextHostId !== prevHostId) {
          notifyBridgeAvailability();
        }
        if (changed) emit();
      } catch {
        // Best-effort refresh
      } finally {
        inflightRefresh = null;
      }
    })();
    return inflightRefresh;
  };

  const ensurePolling = () => {
    if (disposed || pollTimer || listeners.size === 0) return;
    pollTimer = setInterval(() => {
      if (!disposed && listeners.size > 0) {
        void refresh();
      }
    }, 10_000);
  };

  const stopPollingIfIdle = () => {
    if (listeners.size === 0 && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const bridge: PersonalBotHandoffBridge = {
    get botHostId() {
      return botHostId;
    },
    get botName() {
      return botName;
    },
    isManaged(hostId: string, agentId: string): boolean {
      if (!hostId || !agentId) return false;
      return managedKeys.has(`${hostId}:${agentId}`);
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      ensurePolling();
      void refresh();
      return () => {
        listeners.delete(listener);
        stopPollingIfIdle();
      };
    },
    refresh,
    async syncOwnership(input: SyncOwnershipPayload): Promise<boolean> {
      const key = `${input.hostId}:${input.agentId}`;
      try {
        const res = await client.rpc(syncSessionOwnershipRpc, input);
        if (disposed) return res.managed;
        const prev = managedKeys.has(key);
        if (res.managed !== prev) {
          managedKeys = new Set(managedKeys);
          if (res.managed) managedKeys.add(key);
          else managedKeys.delete(key);
          emit();
        }
        return res.managed;
      } catch {
        return managedKeys.has(key);
      }
    },
    async handOff(input: HandOffSessionPayload): Promise<HandOffSessionResult> {
      try {
        const res = await client.rpc(handOffSessionRpc, input);
        if (res.ok) {
          managedKeys = new Set(managedKeys);
          managedKeys.add(`${input.hostId}:${input.agentId}`);
          emit();
        }
        return res;
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async release(hostId: string, agentId: string): Promise<HandOffSessionResult> {
      try {
        const res = await client.rpc(releaseSessionRpc, { hostId, agentId });
        if (res.ok) {
          managedKeys = new Set(managedKeys);
          managedKeys.delete(`${hostId}:${agentId}`);
          emit();
        }
        return res;
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };

  g[HANDOFF_BRIDGE_GLOBAL_KEY] = bridge;
  void refresh();
  notifyBridgeAvailability();

  return () => {
    disposed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    listeners.clear();
    if (g[HANDOFF_BRIDGE_GLOBAL_KEY] === bridge) {
      delete g[HANDOFF_BRIDGE_GLOBAL_KEY];
      notifyBridgeAvailability();
    }
  };
}
