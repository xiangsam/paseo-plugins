import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type RemoteHostLike, resolveSshTargetsForHosts } from "./file-preview";

const DEFAULT_WS_TIMEOUT_MS = 4_000;
const DEFAULT_SSH_TIMEOUT_MS = 10_000;

export async function resolveLocalDaemonWsTarget(
  paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo"),
): Promise<{ url: string; token: string } | null> {
  if (typeof WebSocket !== "function") return null;
  let listen = "127.0.0.1:6767";
  try {
    const raw = await fs.readFile(path.join(paseoHome, "config.json"), "utf8");
    const parsed = JSON.parse(raw) as { daemon?: { listen?: unknown } };
    if (typeof parsed?.daemon?.listen === "string" && parsed.daemon.listen.trim()) {
      listen = parsed.daemon.listen.trim();
    }
  } catch {
    // Default listen address
  }

  if (listen.startsWith("/") || listen.startsWith("unix:") || listen.startsWith("ws+unix:")) {
    return null;
  }

  const normalizedListen = listen
    .replace(/^https?:\/\//i, "")
    .replace(/^wss?:\/\//i, "")
    .replace(/\/.*$/, "");

  const hostPort = normalizedListen.startsWith(":")
    ? `127.0.0.1${normalizedListen}`
    : normalizedListen
        .replace(/^0\.0\.0\.0:/, "127.0.0.1:")
        .replace(/^\[::\]:/, "[::1]:");

  let token = "";
  try {
    token = (await fs.readFile(path.join(paseoHome, "local-credential"), "utf8")).trim();
  } catch {
    // Unauthenticated local daemon
  }

  return { url: `ws://${hostPort}/ws`, token };
}

/**
 * Sends `clear_agent_attention` over the local Paseo daemon loopback WebSocket
 * so completed worker turns already summarized by Personal Bot do not leave
 * redundant unread/attention dots on their workspace row in the sidebar.
 */
export async function clearLocalAgentAttention(
  agentId: string,
  options?: { paseoHome?: string; timeoutMs?: number },
): Promise<boolean> {
  const id = agentId.trim();
  if (!id) return false;
  const target = await resolveLocalDaemonWsTarget(options?.paseoHome);
  if (!target) return false;

  const requestId = `req_${randomUUID()}`;
  const clientId = `plugin-pb-attn-${randomUUID().slice(0, 8)}`;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WS_TIMEOUT_MS;

  return await new Promise<boolean>((resolve) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(target.url);
    } catch {
      resolve(false);
      return;
    }

    let settled = false;
    let sentClear = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Ignore close errors
      }
      resolve(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);

    ws.addEventListener("open", () => {
      try {
        ws.send(
          JSON.stringify({
            type: "hello",
            clientId,
            clientType: "cli",
            protocolVersion: 1,
            ...(target.token ? { auth: { kind: "localCredential", token: target.token } } : {}),
          }),
        );
      } catch {
        finish(false);
      }
    });

    ws.addEventListener("message", (ev) => {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }

      if (data.type === "hello.rejected") {
        finish(false);
        return;
      }

      if (data.type !== "session" || !data.message || typeof data.message !== "object") {
        return;
      }

      const msg = data.message as Record<string, unknown>;
      const payload =
        msg.payload && typeof msg.payload === "object"
          ? (msg.payload as Record<string, unknown>)
          : null;

      if (!sentClear && msg.type === "status" && payload?.status === "server_info") {
        sentClear = true;
        try {
          ws.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "clear_agent_attention",
                agentId: id,
                requestId,
              },
            }),
          );
        } catch {
          finish(false);
        }
        return;
      }

      if (msg.type === "clear_agent_attention_response" && payload?.requestId === requestId) {
        finish(true);
        return;
      }

      if (msg.type === "rpc_error" && msg.requestId === requestId) {
        finish(false);
      }
    });

    ws.addEventListener("error", () => finish(false));
    ws.addEventListener("close", () => finish(false));
  });
}

const REMOTE_CLEAR_ATTENTION_SCRIPT = `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const agentId = process.argv[2] || (process.argv[1] && process.argv[1] !== "-" ? process.argv[1] : "");
if (!agentId || typeof WebSocket !== "function") process.exit(1);

const home = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
let listen = "127.0.0.1:6767";
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
  if (typeof cfg?.daemon?.listen === "string" && cfg.daemon.listen.trim()) {
    listen = cfg.daemon.listen.trim();
  }
} catch {}
if (listen.startsWith("/") || listen.startsWith("unix:") || listen.startsWith("ws+unix:")) process.exit(1);
const norm = listen.replace(/^https?:\\/\\//i, "").replace(/^wss?:\\/\\//i, "").replace(/\\/.*$/, "");
const hostPort = norm.startsWith(":")
  ? "127.0.0.1" + norm
  : norm.replace(/^0\\.0\\.0\\.0:/, "127.0.0.1:").replace(/^\\[::\\]:/, "[::1]:");
let token = "";
try { token = fs.readFileSync(path.join(home, "local-credential"), "utf8").trim(); } catch {}

const reqId = "req_" + crypto.randomUUID();
const ws = new WebSocket("ws://" + hostPort + "/ws");
let sent = false;
const timer = setTimeout(() => { try { ws.close(); } catch {} process.exit(2); }, 4000);

ws.addEventListener("open", () => {
  ws.send(JSON.stringify({
    type: "hello",
    clientId: "plugin-pb-attn-" + crypto.randomUUID().slice(0, 8),
    clientType: "cli",
    protocolVersion: 1,
    ...(token ? { auth: { kind: "localCredential", token } } : {}),
  }));
});
ws.addEventListener("message", (ev) => {
  let d;
  try { d = JSON.parse(String(ev.data)); } catch { return; }
  if (d.type === "hello.rejected") { clearTimeout(timer); ws.close(); process.exit(3); }
  if (d.type !== "session" || !d.message) return;
  const m = d.message;
  const p = m.payload || null;
  if (!sent && m.type === "status" && p && p.status === "server_info") {
    sent = true;
    ws.send(JSON.stringify({
      type: "session",
      message: { type: "clear_agent_attention", agentId, requestId: reqId },
    }));
    return;
  }
  if (m.type === "clear_agent_attention_response" && p && p.requestId === reqId) {
    clearTimeout(timer);
    try { ws.close(); } catch {}
    process.exit(0);
  }
});
ws.addEventListener("error", () => { clearTimeout(timer); process.exit(4); });
`;

async function runRemoteClearViaSsh(
  sshTarget: string,
  agentId: string,
  timeoutMs = DEFAULT_SSH_TIMEOUT_MS,
): Promise<boolean> {
  if (!/^[a-zA-Z0-9._:@-]+$/.test(sshTarget)) return false;
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(agentId)) return false;

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const child = spawn(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=4",
        sshTarget,
        "node",
        "-",
        agentId,
      ],
      { stdio: ["pipe", "ignore", "ignore"] },
    );

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error
      }
      finish(false);
    }, timeoutMs);

    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));

    try {
      child.stdin.write(REMOTE_CLEAR_ATTENTION_SCRIPT);
      child.stdin.end();
    } catch {
      finish(false);
    }
  });
}

export async function clearRemoteAgentAttention(input: {
  agentId: string;
  hostId?: string;
  hostLabel?: string;
  remoteSshHosts?: string;
  remoteHosts?: readonly RemoteHostLike[];
}): Promise<boolean> {
  const sshConfigRaw = await fs
    .readFile(path.join(os.homedir(), ".ssh", "config"), "utf8")
    .catch(() => undefined);

  const candidates = resolveSshTargetsForHosts({
    remoteSshHosts: input.remoteSshHosts,
    sshConfigRaw,
    remoteHosts: input.remoteHosts ?? [],
    preferredHostId: input.hostId,
    preferredHostLabel: input.hostLabel,
  });

  for (const candidate of candidates.slice(0, 2)) {
    const ok = await runRemoteClearViaSsh(candidate.sshTarget, input.agentId);
    if (ok) return true;
  }
  return false;
}

export async function clearWorkerAttention(input: {
  agentId: string;
  isLocal: boolean;
  hostId?: string;
  hostLabel?: string;
  remoteSshHosts?: string;
  remoteHosts?: readonly RemoteHostLike[];
}): Promise<boolean> {
  if (input.isLocal) {
    return await clearLocalAgentAttention(input.agentId);
  }
  return await clearRemoteAgentAttention({
    agentId: input.agentId,
    hostId: input.hostId,
    hostLabel: input.hostLabel,
    remoteSshHosts: input.remoteSshHosts,
    remoteHosts: input.remoteHosts,
  });
}
