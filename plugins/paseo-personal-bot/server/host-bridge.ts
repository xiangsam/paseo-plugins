import crypto from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  AppHostDescriptor,
  BridgeCommand,
  HubHostItem,
} from "../shared/contracts";

export type PaseoApi = PluginHandlerContext["paseo"];

interface PendingBridgeCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class MultiHostBridge {
  private appHosts: AppHostDescriptor[] = [];
  private subscribers = new Map<number, (cmd: BridgeCommand) => Promise<void>>();
  private nextSubId = 1;
  private pending = new Map<string, PendingBridgeCall>();

  updateAppHosts(hosts: AppHostDescriptor[]): void {
    this.appHosts = hosts;
  }

  hasClientBridge(): boolean {
    return this.subscribers.size > 0;
  }

  async addSubscriber(
    push: (cmd: BridgeCommand) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    const id = this.nextSubId++;
    this.subscribers.set(id, push);
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    this.subscribers.delete(id);
  }

  resolveReply(input: {
    requestId: string;
    ok: boolean;
    data?: unknown;
    error?: string;
  }): void {
    const entry = this.pending.get(input.requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(input.requestId);
    if (input.ok) {
      entry.resolve(input.data);
    } else {
      entry.reject(new Error(input.error || "Remote host bridge call failed"));
    }
  }

  async callClientBridge<T = unknown>(
    serverId: string,
    action: BridgeCommand["action"],
    payload: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<T> {
    const push = this.subscribers.values().next().value;
    if (!push) {
      throw new Error(
        `Host "${serverId}" is not daemon-peered and no Paseo app client bridge is connected. Open the Paseo app or pair the host with "paseo host add".`,
      );
    }

    const requestId = `pb-bridge-${crypto.randomUUID()}`;
    const resultPromise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Timed out waiting for host "${serverId}" (${action})`));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
    });

    try {
      await push({ requestId, serverId, action, payload });
    } catch (error) {
      const entry = this.pending.get(requestId);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
      }
      throw error;
    }

    return resultPromise;
  }

  async listKnownHosts(paseo: PaseoApi): Promise<{
    selfId: string;
    selfLabel: string;
    hosts: HubHostItem[];
  }> {
    let selfId = "local";
    let selfLabel = "Local";
    const byId = new Map<string, HubHostItem>();

    try {
      const dir = await paseo.hosts.list();
      selfId = dir.self.serverId;
      selfLabel = dir.self.label || dir.self.serverId;
      byId.set(selfId, {
        serverId: selfId,
        label: selfLabel,
        status: "online",
        isSelf: true,
        transport: "self",
      });

      for (const peer of dir.hosts) {
        if (!peer.serverId) continue;
        byId.set(peer.serverId, {
          serverId: peer.serverId,
          label: peer.label || peer.targetDescription || peer.serverId,
          status: peer.status,
          isSelf: false,
          transport: "daemon",
        });
      }
    } catch {
      byId.set(selfId, {
        serverId: selfId,
        label: selfLabel,
        status: "online",
        isSelf: true,
        transport: "self",
      });
    }

    // Merge hosts connected in the Paseo Desktop/Mobile app (zero-config multi-host!).
    for (const appHost of this.appHosts) {
      const existing = byId.get(appHost.serverId);
      if (!existing) {
        byId.set(appHost.serverId, {
          serverId: appHost.serverId,
          label: appHost.label || appHost.serverId,
          status: this.hasClientBridge() ? appHost.status : "offline",
          isSelf: false,
          transport: "app-bridge",
        });
      } else if (!existing.isSelf && existing.status !== "online" && appHost.status === "online" && this.hasClientBridge()) {
        byId.set(appHost.serverId, {
          ...existing,
          status: "online",
          transport: "app-bridge",
        });
      }
    }

    const hosts = [...byId.values()].sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      if ((a.status === "online") !== (b.status === "online")) {
        return a.status === "online" ? -1 : 1;
      }
      return a.label.localeCompare(b.label);
    });

    return { selfId, selfLabel, hosts };
  }

  async resolveHost(
    paseo: PaseoApi,
    hostQuery?: string,
  ): Promise<HubHostItem | null> {
    const { hosts } = await this.listKnownHosts(paseo);
    return findKnownHost(hosts, hostQuery);
  }

  dispose(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Personal Bot plugin stopped"));
    }
    this.pending.clear();
    this.subscribers.clear();
  }
}

/**
 * Resolves a host query (server id, exact label, or label substring; empty -> self host)
 * against an already-fetched host list, so callers holding a fresh list avoid a second
 * `hosts.list` round trip.
 */
export function findKnownHost(
  hosts: readonly HubHostItem[],
  hostQuery?: string,
): HubHostItem | null {
  const trimmed = hostQuery?.trim();
  if (!trimmed) {
    return hosts.find((h) => h.isSelf) ?? hosts[0] ?? null;
  }
  const lower = trimmed.toLowerCase();
  return (
    hosts.find((h) => h.serverId === trimmed) ??
    hosts.find((h) => h.label.toLowerCase() === lower) ??
    hosts.find((h) => h.label.toLowerCase().includes(lower)) ??
    null
  );
}
