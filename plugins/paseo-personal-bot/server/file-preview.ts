import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const MAX_PREVIEW_BYTES = 200 * 1024;
export const MAX_IMAGE_PREVIEW_BYTES = 5 * 1024 * 1024;
const SIZE_SENTINEL = "__PB_FILE_SIZE_END__";

const IMAGE_EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function detectImageMime(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXT_TO_MIME[ext] ?? null;
}

export interface SshConfigEntry {
  alias: string;
  hostName?: string;
}

export interface RemoteHostLike {
  serverId: string;
  label: string;
  status?: string;
}

export interface FilePreviewResult {
  ok: boolean;
  path: string;
  fileName: string;
  source?: "local" | "ssh" | "none";
  hostLabel?: string;
  sshTarget?: string;
  content?: string;
  imageDataUrl?: string;
  truncated?: boolean;
  totalBytes?: number;
  isBinary?: boolean;
  error?: string;
}

export function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function parseRemoteSshMap(
  raw: string | undefined,
): Array<{ hostKey: string | null; sshTarget: string }> {
  if (!raw?.trim()) return [];
  const entries: Array<{ hostKey: string | null; sshTarget: string }> = [];
  for (const part of raw.split(/[\n,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      const hostKey = trimmed.slice(0, eqIdx).trim();
      const sshTarget = trimmed.slice(eqIdx + 1).trim();
      if (hostKey && sshTarget) {
        entries.push({ hostKey, sshTarget });
      }
    } else {
      entries.push({ hostKey: null, sshTarget: trimmed });
    }
  }
  return entries;
}

export function parseSshConfigEntries(raw: string): SshConfigEntry[] {
  const entries: SshConfigEntry[] = [];
  let currentAliases: string[] = [];
  let currentHostName: string | undefined;

  const flush = () => {
    for (const alias of currentAliases) {
      if (!alias || alias.includes("*") || alias.includes("?") || alias.startsWith("!")) continue;
      entries.push({ alias, ...(currentHostName ? { hostName: currentHostName } : {}) });
    }
    currentAliases = [];
    currentHostName = undefined;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const match = /^([A-Za-z]+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = match[2]!.trim();
    if (key === "host") {
      flush();
      currentAliases = val.split(/\s+/).filter(Boolean);
    } else if (key === "hostname" && !currentHostName) {
      currentHostName = val.split(/\s+/)[0];
    }
  }
  flush();
  return entries;
}

function extractVmOctetSuffix(label: string): string | null {
  // Matches cloud VM names like "VM-8-247-tencentos" -> ".8.247"
  const m = /(?:^|[^0-9])(\d{1,3})-(\d{1,3})(?:[^0-9]|$)/.exec(label);
  if (!m) return null;
  return `.${m[1]}.${m[2]}`;
}

export function resolveSshTargetsForHosts(options: {
  remoteSshHosts?: string;
  sshConfigRaw?: string;
  remoteHosts: readonly RemoteHostLike[];
  preferredHostId?: string;
  preferredHostLabel?: string;
}): Array<{ sshTarget: string; hostLabel: string }> {
  const results: Array<{ sshTarget: string; hostLabel: string }> = [];
  const seen = new Set<string>();
  const add = (sshTarget: string, hostLabel: string) => {
    const clean = sshTarget.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    results.push({ sshTarget: clean, hostLabel });
  };

  const explicit = parseRemoteSshMap(options.remoteSshHosts);
  const sshEntries = options.sshConfigRaw ? parseSshConfigEntries(options.sshConfigRaw) : [];

  const orderedHosts = [...options.remoteHosts].sort((a, b) => {
    const aPref =
      (options.preferredHostId && a.serverId === options.preferredHostId) ||
      (options.preferredHostLabel &&
        a.label.toLowerCase() === options.preferredHostLabel.toLowerCase())
        ? 0
        : 1;
    const bPref =
      (options.preferredHostId && b.serverId === options.preferredHostId) ||
      (options.preferredHostLabel &&
        b.label.toLowerCase() === options.preferredHostLabel.toLowerCase())
        ? 0
        : 1;
    return aPref - bPref;
  });

  // 1. Explicit settings mappings matching known remote hosts
  for (const host of orderedHosts) {
    const lowerLabel = host.label.toLowerCase();
    for (const item of explicit) {
      if (
        item.hostKey &&
        (item.hostKey === host.serverId ||
          item.hostKey.toLowerCase() === lowerLabel ||
          lowerLabel.includes(item.hostKey.toLowerCase()))
      ) {
        add(item.sshTarget, host.label);
      }
    }
  }

  // 2. Explicit mappings without a host match or default fallback entries
  for (const item of explicit) {
    if (!item.hostKey) {
      add(item.sshTarget, orderedHosts[0]?.label || item.sshTarget);
    } else {
      add(item.sshTarget, item.hostKey);
    }
  }

  // 3. Auto-match against ~/.ssh/config by exact alias/hostName or cloud VM IP-suffix
  for (const host of orderedHosts) {
    const lowerLabel = host.label.toLowerCase();
    for (const entry of sshEntries) {
      if (
        entry.alias.toLowerCase() === lowerLabel ||
        entry.hostName?.toLowerCase() === lowerLabel
      ) {
        add(entry.alias, host.label);
      }
    }

    const suffix = extractVmOctetSuffix(host.label);
    if (suffix) {
      const ipMatches = sshEntries
        .filter(
          (e) =>
            (e.hostName && e.hostName.endsWith(suffix)) || e.alias.endsWith(suffix),
        )
        // Prefer friendly non-IP alias (e.g. "dev") over raw IP ("9.135.8.247")
        .sort((a, b) => {
          const aIsIp = /^\d+(?:\.\d+){3}$/.test(a.alias) ? 1 : 0;
          const bIsIp = /^\d+(?:\.\d+){3}$/.test(b.alias) ? 1 : 0;
          return aIsIp - bIsIp;
        });
      for (const m of ipMatches) {
        add(m.alias, host.label);
      }
    }
  }

  return results;
}

function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function readLocalPreview(
  rawPath: string,
  localHostLabel: string,
): Promise<FilePreviewResult | null> {
  const expanded = rawPath.startsWith("~/")
    ? path.join(os.homedir(), rawPath.slice(2))
    : rawPath;
  if (!path.isAbsolute(expanded)) return null;

  try {
    const st = await fs.stat(expanded);
    if (!st.isFile()) {
      return {
        ok: false,
        path: expanded,
        fileName: path.basename(expanded) || expanded,
        source: "local",
        hostLabel: localHostLabel,
        error: "Target path is a directory, not a file.",
      };
    }
    const imageMime = detectImageMime(expanded);
    if (imageMime && st.size > 0 && st.size <= MAX_IMAGE_PREVIEW_BYTES) {
      const imgBuf = await fs.readFile(expanded);
      return {
        ok: true,
        path: expanded,
        fileName: path.basename(expanded) || expanded,
        source: "local",
        hostLabel: localHostLabel,
        totalBytes: st.size,
        truncated: false,
        isBinary: false,
        imageDataUrl: `data:${imageMime};base64,${imgBuf.toString("base64")}`,
      };
    }
    const readLen = Math.min(st.size, MAX_PREVIEW_BYTES);
    const fh = await fs.open(expanded, "r");
    try {
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, 0);
      const slice = buf.subarray(0, bytesRead);
      const binary = looksBinary(slice);
      return {
        ok: true,
        path: expanded,
        fileName: path.basename(expanded) || expanded,
        source: "local",
        hostLabel: localHostLabel,
        totalBytes: st.size,
        truncated: st.size > MAX_PREVIEW_BYTES,
        isBinary: binary,
        content: binary ? undefined : slice.toString("utf8"),
      };
    } finally {
      await fh.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    return {
      ok: false,
      path: expanded,
      fileName: path.basename(expanded) || expanded,
      source: "local",
      hostLabel: localHostLabel,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function readRemoteViaSsh(
  sshTarget: string,
  hostLabel: string,
  remotePath: string,
): Promise<FilePreviewResult | null> {
  const quoted = shellQuotePosix(remotePath);
  const remoteCmd = `f=${quoted}; if [ -f "$f" ]; then wc -c < "$f"; printf '${SIZE_SENTINEL}\n'; head -c ${MAX_PREVIEW_BYTES} -- "$f"; else exit 44; fi`;

  try {
    const { stdout } = await execFileAsync(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=5",
        "-o",
        "StrictHostKeyChecking=accept-new",
        sshTarget,
        remoteCmd,
      ],
      {
        encoding: "buffer",
        maxBuffer: MAX_PREVIEW_BYTES + 64 * 1024,
        timeout: 10_000,
      },
    );

    const sentinelBuf = Buffer.from(`${SIZE_SENTINEL}\n`, "utf8");
    const idx = stdout.indexOf(sentinelBuf);
    if (idx < 0) return null;
    const sizeStr = stdout.subarray(0, idx).toString("utf8").trim();
    const bodyBuf = stdout.subarray(idx + sentinelBuf.length);
    const parsedSize = Number.parseInt(sizeStr, 10);
    const totalBytes = Number.isFinite(parsedSize) ? parsedSize : bodyBuf.length;
    const binary = looksBinary(bodyBuf);

    return {
      ok: true,
      path: remotePath,
      fileName: path.posix.basename(remotePath) || remotePath,
      source: "ssh",
      hostLabel,
      sshTarget,
      totalBytes,
      truncated: totalBytes > MAX_PREVIEW_BYTES,
      isBinary: binary,
      content: binary ? undefined : bodyBuf.toString("utf8"),
    };
  } catch {
    return null;
  }
}

export async function readFilePreview(input: {
  filePath: string;
  localHostLabel: string;
  remoteHosts: readonly RemoteHostLike[];
  remoteSshHosts?: string;
  preferredHostId?: string;
  preferredHostLabel?: string;
}): Promise<FilePreviewResult> {
  const cleanPath = input.filePath.trim();
  const fileName = path.posix.basename(cleanPath) || cleanPath;

  if (!cleanPath || (!cleanPath.startsWith("/") && !cleanPath.startsWith("~/"))) {
    return {
      ok: false,
      path: cleanPath,
      fileName,
      source: "none",
      error: "Only absolute file paths can be previewed.",
    };
  }

  // 1. Try local filesystem first
  const localRes = await readLocalPreview(cleanPath, input.localHostLabel);
  if (localRes) return localRes;

  // 2. Try remote hosts via non-interactive SSH (explicit setting or ~/.ssh/config auto-match)
  let sshConfigRaw: string | undefined;
  try {
    sshConfigRaw = await fs.readFile(path.join(os.homedir(), ".ssh", "config"), "utf8");
  } catch {
    sshConfigRaw = undefined;
  }

  const candidates = resolveSshTargetsForHosts({
    remoteSshHosts: input.remoteSshHosts,
    sshConfigRaw,
    remoteHosts: input.remoteHosts,
    preferredHostId: input.preferredHostId,
    preferredHostLabel: input.preferredHostLabel,
  });

  for (const candidate of candidates) {
    const remoteRes = await readRemoteViaSsh(candidate.sshTarget, candidate.hostLabel, cleanPath);
    if (remoteRes) return remoteRes;
  }

  return {
    ok: false,
    path: cleanPath,
    fileName,
    source: "none",
    error:
      candidates.length > 0
        ? `File not found locally or via SSH (${candidates.map((c) => c.sshTarget).join(", ")}).`
        : "File not found locally. To preview files on a remote host, configure its SSH alias in Personal Bot Settings (Remote SSH hosts, e.g. VM-8-247-tencentos=dev).",
  };
}
